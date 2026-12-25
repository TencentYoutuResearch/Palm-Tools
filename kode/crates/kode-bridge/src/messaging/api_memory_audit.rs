//! Owner-only memory routes added with tiered admission. Each handler only
//! admits the owner and validates its input; the work lives in
//! `integrations`, next to the other memory operations.
use super::{admin, valid_memory_id, Error, Hub};
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Deserialize;
use std::sync::Arc;

type Result<T> = std::result::Result<T, Error>;

#[derive(Deserialize)]
pub(super) struct MemoryAutoCommittedQuery {
    pub(super) hours: Option<u64>,
    pub(super) scope: Option<String>,
}
/// Silent audit trail of automatic admission, for the daily summary.
pub(super) async fn auto_committed(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Query(query): Query<MemoryAutoCommittedQuery>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(
        crate::messaging::integrations::memory_auto_committed(
            &hub,
            query.hours.unwrap_or(24 * 7),
            query.scope.as_deref(),
        )
        .await?,
    ))
}
#[derive(Deserialize)]
pub(super) struct MemoryExperiencesQuery {
    pub(super) scope: Option<String>,
}
pub(super) async fn experiences(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Query(query): Query<MemoryExperiencesQuery>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(
        crate::messaging::integrations::memory_experiences(&hub, query.scope.as_deref()).await?,
    ))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MemoryParityRequest {
    pub(super) index: String,
    #[serde(default)]
    pub(super) scope: Option<String>,
}
pub(super) async fn parity(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(input): Json<MemoryParityRequest>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    let index = std::path::PathBuf::from(&input.index);
    if !index.is_absolute() || input.index.contains(['\0', '\n']) {
        return Err(Error(
            StatusCode::BAD_REQUEST,
            "Absolute MEMORY.md path required".into(),
        ));
    }
    Ok(Json(
        crate::messaging::integrations::memory_parity(&hub, &index, input.scope.as_deref()).await?,
    ))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MemoryRevertRequest {
    #[serde(default)]
    pub(super) reason: String,
}
pub(super) async fn revert(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<MemoryRevertRequest>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    if !valid_memory_id(&id) {
        return Err(Error(StatusCode::BAD_REQUEST, "Invalid memory ID".into()));
    }
    Ok(Json(
        crate::messaging::integrations::memory_revert(&hub, &id, &input.reason).await?,
    ))
}
