use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MemoryTool {name:String,arguments:serde_json::Value}
pub(super) async fn memory_tool(State(hub): State<Arc<Hub>>, h: HeaderMap,Json(input):Json<MemoryTool>)->Result<Json<serde_json::Value>> {
    let source=match auth(&hub,&h)? {Principal::Admin=>"owner".into(),Principal::Session(source)=>source};
    let shared_proposal = input.name == "memory_propose"
        && input.arguments["scope"] == "shared" && input.arguments["force"] != true;
    let mut output = super::super::integrations::tool(&hub, &source, &input.name, input.arguments).await?;
    if shared_proposal && super::super::ext::session_tools::session_owner(&hub, &source).ok().flatten().is_some() {
        output["scope_hint"] = json!("Shared scope was explicitly requested. Prefer project:* for project-specific facts and bot:* for partner-specific facts. Use shared for knowledge that applies across projects.");
    }
    Ok(Json(output))
}
pub(super) fn valid_memory_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
pub(super) async fn memory_git_status(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(super::super::integrations::memory_git_status(&hub).await?))
}

pub(super) async fn memory_git_configure(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(input): Json<super::super::integrations::MemoryGitOptions>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(super::super::integrations::memory_git_configure(&hub, input).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MemoryGitSync {
    #[serde(default)]
    pull_only: bool,
}

pub(super) async fn memory_git_sync(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(input): Json<MemoryGitSync>,
) -> Result<Json<kode_memory::SyncReport>> {
    admin(&hub, &h)?;
    Ok(Json(super::super::integrations::memory_git_sync(&hub, input.pull_only).await?))
}

#[derive(Deserialize)]
pub(super) struct MemoryPendingQuery {
    scope: Option<String>,
}
pub(super) async fn memory_pending_list(State(hub): State<Arc<Hub>>, h: HeaderMap, Query(query): Query<MemoryPendingQuery>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(super::super::integrations::memory_pending(&hub, query.scope.as_deref()).await?))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MemoryReviewRequest {
    verdict: super::super::integrations::ReviewVerdict,
}
pub(super) async fn memory_pending_review(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<MemoryReviewRequest>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    if !valid_memory_id(&id) {
        return Err(Error(StatusCode::BAD_REQUEST, "Invalid memory ID".into()));
    }
    Ok(Json(super::super::integrations::memory_review(&hub, &id, input.verdict).await?))
}
#[derive(Deserialize)]
pub(super) struct MemoryFactsQuery {
    q: Option<String>,
    scope: Option<String>,
    limit: Option<usize>,
    graph: Option<String>,
}
pub(super) async fn memory_facts_list(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Query(query): Query<MemoryFactsQuery>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    let max_limit = if query.graph.as_deref() == Some("1") {
        1000
    } else {
        100
    };
    Ok(Json(
        super::super::integrations::memory_facts(
            &hub,
            query.q.as_deref(),
            query.scope.as_deref(),
            query.limit.unwrap_or(50).clamp(1, max_limit),
        )
        .await?,
    ))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MemoryDeprecateRequest {
    #[serde(default)]
    reason: String,
}
pub(super) async fn memory_fact_verify(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    if !valid_memory_id(&id) {
        return Err(Error(StatusCode::BAD_REQUEST, "Invalid memory ID".into()));
    }
    Ok(Json(super::super::integrations::memory_verify(&hub, &id).await?))
}
pub(super) async fn memory_fact_deprecate(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<MemoryDeprecateRequest>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    if !valid_memory_id(&id) {
        return Err(Error(StatusCode::BAD_REQUEST, "Invalid memory ID".into()));
    }
    Ok(Json(
        super::super::integrations::memory_deprecate(&hub, &id, &input.reason).await?,
    ))
}

use kode_memory::runtime_context::{AutoDigest, kode_locale, normalize_locale, save_kode_locale};

fn digest_config_view(hub: &Hub) -> serde_json::Value {
    let config = AutoDigest::load();
    let mut view = json!(config);
    view["pa_private_sessions"] = json!(super::super::pa_local::private_session_ids(hub));
    view["effective_content_locale"] = json!(config.content_locale());
    view["kode_locale"] = json!(kode_locale());
    view
}

pub(super) async fn digest_config(State(hub): State<Arc<Hub>>, h: HeaderMap) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(digest_config_view(&hub)))
}

pub(super) async fn save_digest(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(mut input): Json<serde_json::Value>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    if let Some(fields) = input.as_object_mut() {
        fields.remove("pa_private_sessions");
        fields.remove("effective_content_locale");
        fields.remove("kode_locale");
    }
    let input: AutoDigest = serde_json::from_value(input)
        .map_err(|error| Error(StatusCode::UNPROCESSABLE_ENTITY, error.to_string()))?;
    tokio::task::spawn_blocking(move || input.save()).await.map_err(anyhow::Error::from)??;
    Ok(Json(digest_config_view(&hub)))
}

pub(super) async fn save_memory_locale(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    input: std::result::Result<Json<serde_json::Value>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    super::super::agent_authority::require_local_owner(&hub)?;
    let Json(input) = input.map_err(|error| Error(StatusCode::BAD_REQUEST, error.body_text()))?;
    let locale = match input.as_object().filter(|fields| fields.len() == 1).and_then(|fields| fields.get("locale")) {
        Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::String(locale)) => Some(
            normalize_locale(locale).ok_or_else(|| Error(StatusCode::BAD_REQUEST, "Invalid Kode locale".into()))?,
        ),
        _ => return Err(Error(StatusCode::BAD_REQUEST, "Invalid Kode locale".into())),
    };
    Ok(Json(tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        save_kode_locale(locale.as_deref())?;
        Ok(json!({
            "kode_locale": kode_locale(),
            "effective_content_locale": AutoDigest::load().content_locale(),
        }))
    }).await.map_err(anyhow::Error::from)??))
}

pub(super) async fn run_digest(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(input): Json<super::super::integrations::digest::Request>) -> Result<Json<serde_json::Value>> {
    admin(&hub, &h)?;
    Ok(Json(super::super::integrations::digest::run(&hub, input).await?))
}
