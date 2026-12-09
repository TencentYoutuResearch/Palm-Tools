//! Shared SSH host deployment/connection core. GUI and DSH are only frontends:
//! both talk to the admin API in `api.rs`, which uses these modules exclusively.
pub mod migration;
pub mod records;
pub mod ssh;
