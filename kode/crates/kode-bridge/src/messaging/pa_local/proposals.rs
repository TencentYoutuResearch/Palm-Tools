use super::*;

#[derive(Deserialize)]
pub(crate) struct ProposalQuery {
    status: Option<String>,
}

pub(crate) async fn proposals(
    Extension(ctx): Extension<Arc<Ctx>>,
    axum::extract::Query(query): axum::extract::Query<ProposalQuery>,
) -> Result<Json<Value>, super::super::ext::Error> {
    let local = LocalStore::open(&ctx).map_err(ext_storage_error)?;
    let pending = match query.status.as_deref() {
        None | Some("pending") => true,
        Some("all") => false,
        Some(_) => {
            return Err(super::super::ext::Error(
                StatusCode::BAD_REQUEST,
                "Unknown proposal status".into(),
            ))
        }
    };
    let mut proposals = match &local.hub {
        Some(hub) => super::super::ext::pa_proposals(hub, false)?,
        None => Vec::new(),
    };
    #[derive(Deserialize)]
    struct RemoteProposals {
        proposals: Vec<kode_relay_protocol::PaGlobalProposal>,
    }
    let resource = if pending {
        "proposals?status=pending"
    } else {
        "proposals?status=all"
    };
    if let Some((_, remote)) =
        crate::cloud_sync::CloudSyncManager::pa_view::<RemoteProposals>(&ctx, resource).await
    {
        for proposal in remote.proposals {
            if !proposals.iter().any(|local| local.id == proposal.id) {
                proposals.push(proposal);
            }
        }
    }
    if pending {
        proposals.retain(|proposal| proposal.status == "pending");
    }
    Ok(Json(
        json!({"total": proposals.len(), "proposals": proposals}),
    ))
}

pub(crate) fn team_proposals(ctx: &Ctx, pending: bool) -> Result<Value, super::super::ext::Error> {
    let local = LocalStore::open(ctx).map_err(ext_storage_error)?;
    let proposals = match local.hub {
        Some(hub) => super::super::ext::pa_proposals(&hub, pending)?,
        None => Vec::new(),
    };
    Ok(json!({"proposals":proposals}))
}

#[derive(Deserialize, Serialize)]
pub(crate) struct ReviewInput {
    action: String,
    expected_version: Option<i64>,
}

pub(crate) async fn review(
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<String>,
    Json(input): Json<ReviewInput>,
) -> Result<Json<Value>, super::super::ext::Error> {
    match review_local(&ctx, &id, &input).await {
        Err(error) if error.0 == StatusCode::NOT_FOUND && super::super::valid_id(&id) => {
            match crate::cloud_sync::CloudSyncManager::review_pa_proposal(&ctx, &id, json!(input)).await {
                Some(Ok(value)) => Ok(Json(value)),
                Some(Err(status)) => Err(super::super::ext::Error(status, if status == StatusCode::CONFLICT {
                    "PA proposal changed".into()
                } else {
                    "Relay could not review the PA proposal".into()
                })),
                None => Err(error),
            }
        }
        Ok(result) => {
            super::super::ext::flush_pa_proposals(&ctx).await;
            Ok(result)
        }
        Err(error) => Err(error),
    }
}

pub(crate) async fn review_local(
    ctx: &Arc<Ctx>, id: &str, input: &ReviewInput,
) -> Result<Json<Value>, super::super::ext::Error> {
    let local = LocalStore::open(ctx).map_err(ext_storage_error)?;
    let hub = local.hub.as_ref().ok_or_else(|| {
        super::super::ext::Error(StatusCode::NOT_FOUND, "Local proposal not found".into())
    })?;
    let proposal = super::super::ext::pa_review(hub, id, &input.action, input.expected_version)?;
    if input.action == "discuss_with_pa" {
        let proposed = PaInboxMessage {
            attachments: vec![],
            mode: None,
            message_id: uuid::Uuid::new_v4().to_string(),
            client_msg_id: uuid::Uuid::new_v4().to_string(),
            text: format!("Discuss proposal {id}. Evidence: {}", proposal.evidence),
            context_proposal_id: Some(id.into()),
            target_device_id: None,
            backend_key: None,
            model: None,
            reasoning_effort: None,
        };
        let discuss_message_id = enqueue(&local.store, proposed.clone())
            .await
            .map_err(ext_storage_error)?;
        let receipt = dispatch(ctx, hub, &proposed).await.map_err(ext_storage_error)?;
        return Ok(Json(json!({
            "proposal": proposal,
            "discuss_message_id": discuss_message_id,
            "session_id": receipt["id"],
        })));
    }
    super::super::ext::queue_reviewed_pa_proposal(ctx, hub, &proposal)?;
    crate::cloud_sync::CloudSyncManager::notify_pa_changed(ctx);
    Ok(Json(json!({"proposal": proposal})))
}

pub(super) fn ext_storage_error(_: ApiError) -> super::super::ext::Error {
    super::super::ext::Error(
        StatusCode::SERVICE_UNAVAILABLE,
        "PA storage is unavailable".into(),
    )
}

pub(crate) type ActivityBatch = (
    Vec<kode_relay_protocol::PaEpisode>,
    Vec<kode_relay_protocol::PaActiveThread>,
);

pub(crate) async fn refresh_cloud_profile(ctx: &Ctx) {
    if let Ok(local) = LocalStore::open(ctx) {
        if let Err(error) = sync_profile(ctx, &local.store).await {
            tracing::warn!(?error, "PA profile synchronization failed");
        }
    }
}

pub(crate) async fn activity_batch(_ctx:&Ctx)->Option<ActivityBatch>{None}
