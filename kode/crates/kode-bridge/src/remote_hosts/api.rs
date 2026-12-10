//! Admin-only API shared by GUI and DSH. Peer link tokens are rejected by
//! `auth_layer`'s path whitelist before any handler here can run.
use crate::remote_hosts::{
    deploy::{DeployRequest, SshExecutor},
    jobs::{JobState, Jobs},
    records::{self, HostRecord, HostServices, HostStore, MigrationInput},
    ssh::{self, CancelToken, SshArgs, SshTarget},
};
use axum::{
    extract::{DefaultBodyLimit, Path},
    routing::{get, post},
    Extension, Json, Router,
};
use base64::Engine;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc, time::Duration};

const MAX_BODY: usize = 8 * 1024 * 1024;

#[derive(Debug)]
pub struct HostsError(axum::http::StatusCode, &'static str, String);

impl axum::response::IntoResponse for HostsError {
    fn into_response(self) -> axum::response::Response {
        (
            self.0,
            Json(json!({ "error": self.1, "detail": self.2 })),
        )
            .into_response()
    }
}

type ApiResult<T> = Result<T, HostsError>;

fn bad(message: impl Into<String>) -> HostsError {
    HostsError(axum::http::StatusCode::BAD_REQUEST, "bad_request", message.into())
}
fn missing(message: impl Into<String>) -> HostsError {
    HostsError(axum::http::StatusCode::NOT_FOUND, "not_found", message.into())
}
/// Never echo a link/dsh/admin token in progress or error output. Long opaque
/// words and `token=`/`Bearer` values are replaced before they reach a client.
fn redact(text: &str) -> String {
    text.split_whitespace()
        .map(|word| {
            let opaque = word
                .trim_matches(|c: char| !c.is_ascii_alphanumeric())
                .len()
                >= 32;
            if opaque || word.starts_with("token=") || word.eq_ignore_ascii_case("bearer") {
                "[redacted]".to_string()
            } else {
                word.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn internal(error: anyhow::Error) -> HostsError {
    // ssh::exec never logs argv/stdin; strip secrets from the process' own text.
    HostsError(
        axum::http::StatusCode::INTERNAL_SERVER_ERROR,
        "internal",
        redact(&error.to_string()),
    )
}

/// In-flight exec/upload operations, cancellable by id or client disconnect.
#[derive(Default)]
pub struct Ops {
    tokens: Mutex<HashMap<String, CancelToken>>,
}

impl Ops {
    fn begin(&self, id: Option<String>) -> (String, CancelToken) {
        let id = id.unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string());
        let token = CancelToken::new();
        self.tokens.lock().insert(id.clone(), token.clone());
        (id, token)
    }
    fn end(&self, id: &str) {
        self.tokens.lock().remove(id);
    }
    fn cancel(&self, id: &str) -> bool {
        self.tokens.lock().get(id).map(|t| t.cancel()).is_some()
    }
}

/// Dropping the handler's guard cancels the remote process on client disconnect.
struct OpGuard {
    ops: Arc<Ops>,
    id: String,
    token: CancelToken,
}
impl Drop for OpGuard {
    fn drop(&mut self) {
        self.ops.end(&self.id);
        self.token.cancel();
    }
}

/// Injectable job launcher so the API can be tested without opening an SSH
/// connection. Production installs `SshJobStarter`.
pub trait JobStarter: Send + Sync {
    fn start(&self, jobs: &Arc<Jobs>, id: &str, ctx: &Arc<crate::Ctx>) -> anyhow::Result<JobState>;
}

pub struct SshJobStarter;

impl JobStarter for SshJobStarter {
    fn start(&self, jobs: &Arc<Jobs>, id: &str, ctx: &Arc<crate::Ctx>) -> anyhow::Result<JobState> {
        let hub = ctx.node_hub.lock().upgrade();
        let local_node = hub.as_ref().map(|h| h.node_id().to_owned()).unwrap_or_default();
        jobs.start(id, SshExecutor::new(local_node.clone(), hub), local_node)
    }
}

pub fn router(ctx: Arc<crate::Ctx>, jobs: Arc<Jobs>, ops: Arc<Ops>) -> Router {
    Router::new()
        .route("/api/v1/hosts", get(list_hosts).post(create_host))
        .route(
            "/api/v1/hosts/:node",
            get(get_host).patch(patch_host).delete(delete_host),
        )
        .route("/api/v1/hosts/:node/exec", post(exec_host))
        .route("/api/v1/hosts/:node/upload", post(upload_host))
        .route("/api/v1/hosts/deploy", get(list_jobs).post(create_job))
        .route("/api/v1/hosts/deploy/:id", get(get_job))
        .route("/api/v1/hosts/deploy/:id/cancel", post(cancel_job))
        .route("/api/v1/hosts/ops/:id/cancel", post(cancel_op))
        .route("/api/v1/hosts/migrate", post(migrate))
        .layer(Extension(Arc::new(SshJobStarter) as Arc<dyn JobStarter>))
        .layer(Extension(ops))
        .layer(Extension(jobs))
        .layer(Extension(ctx))
        .layer(DefaultBodyLimit::max(MAX_BODY))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateHostReq {
    #[serde(default)]
    pub node_id: Option<String>,
    pub display_name: String,
    pub ssh: SshTarget,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PatchHostReq {
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub ssh: Option<SshTarget>,
    #[serde(default)]
    pub services: Option<HostServices>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExecReq {
    pub command: String,
    /// stdin as base64; the caller cannot inject ssh host/port/config here.
    #[serde(default)]
    pub stdin_base64: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub op_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UploadReq {
    pub remote_path: String,
    #[serde(default)]
    pub local_path: Option<String>,
    #[serde(default)]
    pub content_base64: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub op_id: Option<String>,
    #[serde(default)]
    pub recursive: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MigrationReq {
    pub source: String,
    #[serde(default)]
    pub entries: Vec<Value>,
}

#[derive(Serialize)]
pub struct ExecResponse {
    pub op_id: String,
    pub code: i32,
    pub stdout_base64: String,
    pub stderr_base64: String,
}

fn store(ctx: &crate::Ctx) -> Arc<HostStore> {
    Arc::clone(&ctx.hosts)
}

fn args_for(ctx: &crate::Ctx, node: &str) -> ApiResult<(HostRecord, SshArgs)> {
    let record = ctx
        .hosts
        .get(node)
        .ok_or_else(|| missing(format!("unknown host: {node}")))?;
    if record.ssh.host.is_empty() {
        return Err(bad("host has no SSH transport"));
    }
    let args = SshArgs::new(&record.ssh).map_err(|e| bad(e.to_string()))?;
    Ok((record, args))
}

fn timeout(req_ms: Option<u64>) -> Option<Duration> {
    req_ms.map(Duration::from_millis)
}

fn decode_base64(value: Option<&str>) -> ApiResult<Option<Vec<u8>>> {
    value
        .map(|raw| {
            base64::engine::general_purpose::STANDARD
                .decode(raw)
                .map_err(|_| bad("invalid base64 payload"))
        })
        .transpose()
}

async fn list_hosts(Extension(ctx): Extension<Arc<crate::Ctx>>) -> Json<Value> {
    Json(json!({ "hosts": ctx.hosts.list().iter().map(HostRecord::public_view).collect::<Vec<_>>() }))
}

async fn get_host(
    Extension(ctx): Extension<Arc<crate::Ctx>>,
    Path(node): Path<String>,
) -> ApiResult<Json<Value>> {
    let record = ctx
        .hosts
        .get(&node)
        .ok_or_else(|| missing(format!("unknown host: {node}")))?;
    Ok(Json(json!(record.public_view())))
}

async fn create_host(
    Extension(ctx): Extension<Arc<crate::Ctx>>,
    Json(req): Json<CreateHostReq>,
) -> ApiResult<Json<Value>> {
    req.ssh.validate().map_err(|e| bad(e.to_string()))?;
    if req.display_name.is_empty() {
        return Err(bad("display name is required"));
    }
    let node_id = req
        .node_id
        .filter(|id| !id.is_empty())
        .unwrap_or_else(|| records::stable_id(&req.ssh));
    let mut record = ctx.hosts.get(&node_id).unwrap_or_else(|| HostRecord::new(&node_id, req.ssh.clone()));
    record.ssh = req.ssh;
    record.display_name = req.display_name;
    store(&ctx).upsert(record.clone()).map_err(internal)?;
    Ok(Json(json!(record.public_view())))
}

async fn patch_host(
    Extension(ctx): Extension<Arc<crate::Ctx>>,
    Path(node): Path<String>,
    Json(req): Json<PatchHostReq>,
) -> ApiResult<Json<Value>> {
    let mut record = ctx
        .hosts
        .get(&node)
        .ok_or_else(|| missing(format!("unknown host: {node}")))?;
    if let Some(name) = req.display_name {
        if name.is_empty() {
            return Err(bad("display name is required"));
        }
        record.display_name = name;
    }
    if let Some(ssh) = req.ssh {
        ssh.validate().map_err(|e| bad(e.to_string()))?;
        record.ssh = ssh;
    }
    if let Some(services) = req.services {
        record.services = services;
    }
    store(&ctx).upsert(record.clone()).map_err(internal)?;
    Ok(Json(json!(record.public_view())))
}

async fn delete_host(
    Extension(ctx): Extension<Arc<crate::Ctx>>,
    Path(node): Path<String>,
) -> ApiResult<Json<Value>> {
    let record = ctx
        .hosts
        .get(&node)
        .ok_or_else(|| missing(format!("unknown host: {node}")))?;
    // Cascade: peer (link token), SSH tunnels and service attachments all go.
    if let Some(hub) = ctx.node_hub.lock().upgrade() {
        let _ = hub.unregister_peer(&record.node_id);
    }
    if !record.ssh.host.is_empty() {
        ctx.ssh_pool
            .close(&crate::ssh_pool::SshTunnelKey {
                host: record.ssh.host.clone(),
                port: record.ssh.port,
                remote_port: record.remote_port.unwrap_or(47870),
                config_file: record.ssh.config_file.clone(),
                use_config_port: record.ssh.use_config_port,
            })
            .await;
    }
    let removed = store(&ctx).remove(&record.node_id).map_err(internal)?;
    Ok(Json(json!({ "deleted": removed.is_some(), "node_id": record.node_id })))
}

async fn exec_host(
    Extension(ctx): Extension<Arc<crate::Ctx>>,
    Extension(ops): Extension<Arc<Ops>>,
    Path(node): Path<String>,
    Json(req): Json<ExecReq>,
) -> ApiResult<Json<ExecResponse>> {
    let (_, args) = args_for(&ctx, &node)?;
    let stdin = decode_base64(req.stdin_base64.as_deref())?;
    let (id, token) = ops.begin(req.op_id);
    let _guard = OpGuard { ops, id: id.clone(), token: token.clone() };
    let out = ssh::exec(&args, &req.command, stdin, timeout(req.timeout_ms), &token)
        .await
        .map_err(internal)?;
    Ok(Json(ExecResponse {
        op_id: id,
        code: out.code,
        stdout_base64: base64::engine::general_purpose::STANDARD.encode(&out.stdout),
        stderr_base64: base64::engine::general_purpose::STANDARD.encode(&out.stderr),
    }))
}

async fn upload_host(
    Extension(ctx): Extension<Arc<crate::Ctx>>,
    Extension(ops): Extension<Arc<Ops>>,
    Path(node): Path<String>,
    Json(req): Json<UploadReq>,
) -> ApiResult<Json<ExecResponse>> {
    let (_, args) = args_for(&ctx, &node)?;
    if req.remote_path.is_empty() {
        return Err(bad("remote_path is required"));
    }
    let (id, token) = ops.begin(req.op_id);
    let _guard = OpGuard { ops, id: id.clone(), token: token.clone() };
    let out = match (req.local_path.as_ref(), decode_base64(req.content_base64.as_deref())?) {
        (Some(local), _) => {
            ssh::upload_file(&args, std::path::Path::new(local), &req.remote_path, req.recursive, timeout(req.timeout_ms), &token).await
        }
        (None, Some(data)) => {
            ssh::upload_bytes(&args, data, &req.remote_path, timeout(req.timeout_ms), &token).await
        }
        _ => return Err(bad("local_path or content_base64 is required")),
    }
    .map_err(internal)?;
    Ok(Json(ExecResponse {
        op_id: id,
        code: out.code,
        stdout_base64: base64::engine::general_purpose::STANDARD.encode(&out.stdout),
        stderr_base64: base64::engine::general_purpose::STANDARD.encode(&out.stderr),
    }))
}

async fn create_job(
    Extension(ctx): Extension<Arc<crate::Ctx>>,
    Extension(jobs): Extension<Arc<Jobs>>,
    Extension(starter): Extension<Arc<dyn JobStarter>>,
    Json(req): Json<DeployRequest>,
) -> ApiResult<Json<JobState>> {
    let state = jobs
        .create(req, |id| ctx.hosts.get(id).is_some())
        .map_err(|e| bad(e.to_string()))?;
    starter
        .start(&jobs, &state.id, &ctx)
        .map(Json)
        .map_err(internal)
}

async fn list_jobs(Extension(jobs): Extension<Arc<Jobs>>) -> Json<Value> {
    Json(json!({ "jobs": jobs.list() }))
}

async fn get_job(
    Extension(jobs): Extension<Arc<Jobs>>,
    Path(id): Path<String>,
) -> ApiResult<Json<JobState>> {
    jobs.state(&id).map(Json).ok_or_else(|| missing("unknown deployment job"))
}

async fn cancel_job(
    Extension(jobs): Extension<Arc<Jobs>>,
    Path(id): Path<String>,
) -> ApiResult<Json<JobState>> {
    jobs.cancel(&id).map(Json).map_err(internal)
}

async fn cancel_op(
    Extension(ops): Extension<Arc<Ops>>,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    Ok(Json(json!({ "cancelled": ops.cancel(&id) })))
}

/// Explicit, one-shot migration push (GUI/dsh may also let the bridge read
/// their legacy document once at startup; either path is idempotent).
async fn migrate(
    Extension(ctx): Extension<Arc<crate::Ctx>>,
    Json(req): Json<MigrationReq>,
) -> ApiResult<Json<Value>> {
    let peers = ctx
        .node_hub
        .lock()
        .upgrade()
        .map(|h| h.managed_peers())
        .unwrap_or_default();
    let mut input = MigrationInput { peers, ..Default::default() };
    match req.source.as_str() {
        "gui_endpoints" => {
            input.gui_endpoints = serde_json::from_value(Value::Array(req.entries))
                .map_err(|e| bad(e.to_string()))?;
            input.gui_endpoints_ready = true;
        }
        "dsh_ssh_hosts" => {
            input.dsh_ssh_hosts = serde_json::from_value(Value::Array(req.entries))
                .map_err(|e| bad(e.to_string()))?;
            input.dsh_ssh_hosts_ready = true;
        }
        other => return Err(bad(format!("unknown migration source: {other}"))),
    }
    store(&ctx).migrate(&input).map_err(internal)?;
    Ok(Json(json!({ "migration": ctx.hosts.document().migration })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn errors_never_carry_tokens() {
        let text = redact("bootstrap failed Bearer 0123456789abcdef0123456789abcdef for token=abcdef0123456789");
        assert!(!text.contains("0123456789abcdef"));
        assert!(!text.contains("abcdef0123456789"));
        assert!(text.contains("[redacted]"));
        assert!(text.contains("bootstrap"));
    }
}
