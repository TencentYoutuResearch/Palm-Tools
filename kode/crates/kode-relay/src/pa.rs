//! Authenticated PA account state.

use axum::{extract::State, http::HeaderMap, Json};
use kode_relay_protocol::GlobalPaSnapshot;
use serde_json::{json, Value};

use crate::{now_ms, ApiError, RelayState};

pub(crate) async fn state(
    State(relay): State<RelayState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let caller = relay.authenticate(&headers).await?;
    let db = caller.state_db.as_ref().ok_or(ApiError::Unavailable)?;
    let tenant = caller.tenant.lock();
    let (pa_state, mut devices, proposals, pending_inbox_count) = db
        .read_pa_state(&caller.user_id, now_ms() as i64)
        .map_err(|error| {
            tracing::warn!(%error, "could not load PA state");
            ApiError::Unavailable
        })?;
    for summary in &mut devices {
        summary.online = tenant
            .devices
            .get(&summary.device_id)
            .is_some_and(|device| device.agent.is_some());
    }
    let pending_proposals_count = proposals.len();
    let mut snapshot = GlobalPaSnapshot {
        devices: devices.clone(),
        pending_proposals: proposals,
    };
    snapshot.trim_to_budget();
    Ok(Json(json!({
        "pa_state": pa_state,
        "snapshot": snapshot,
        "devices": devices,
        "pending_inbox_count": pending_inbox_count,
        "pending_proposals_count": pending_proposals_count,
    })))
}
