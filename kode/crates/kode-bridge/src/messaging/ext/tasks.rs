//! Bot tasks: what a bot is tracking for the user. A task may be linked to
//! the conversation doing it; that conversation's turns, questions and exit
//! are reported to the bot, and tasks that stall or run late are raised.
//! Plans (`kind: plan`) wait for the user to approve their steps; drafted
//! outbound messages (`kind: outbound`) wait for the user to send them.
use super::{attention, store::TaskRecord, Error, Result};
use crate::messaging::{bots, session_tree, Hub};
use crate::messaging::model::{MAX_CONTENT_BYTES, valid_id};
use axum::{
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use kode_protocol::{BotTaskKind, BotTaskStatus};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

/// Generated from the shared protocol enum so every runtime agrees on the wire.
pub const STATUSES: &[&str] = &[
    BotTaskStatus::Planned.as_str(),
    BotTaskStatus::InProgress.as_str(),
    BotTaskStatus::Waiting.as_str(),
    BotTaskStatus::NeedsUser.as_str(),
    BotTaskStatus::Done.as_str(),
    BotTaskStatus::Cancelled.as_str(),
];
const KINDS: &[&str] = &[
    BotTaskKind::Task.as_str(),
    BotTaskKind::Plan.as_str(),
    BotTaskKind::Outbound.as_str(),
    BotTaskKind::Proposal.as_str(),
];
const NEEDS_USER_REMIND_MS: u64 = 24 * 3_600_000;
/// No word from the conversation doing a task for this long raises it.
pub const STALL_MS: u64 = 2 * 3_600_000;
const RECENT_CLOSED_MS: u64 = 7 * 24 * 3_600_000;
pub(super) const MAX_OPEN: usize = 200;
/// Shared reminder appended to task/plan/scheduler notices so models speak
/// task titles/content to the user instead of raw `task-...` IDs.
pub(super) const USER_REPLY_TASK_HINT: &str = "（说任务标题/内容，不要直接报 task_id）";

const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const SHORT_ID_LEN: usize = 10;

pub(in crate::messaging) fn short_id(id: &str) -> String {
    use sha2::{Digest, Sha256};

    // Hash the full key, including legacy non-UUID keys, so all 50 bits
    // carry entropy regardless of the UUID version or key prefix.
    let digest = Sha256::digest(id.as_bytes());
    let prefix = u64::from_be_bytes(digest[..8].try_into().expect("SHA-256 prefix"));
    (0..SHORT_ID_LEN)
        .map(|i| CROCKFORD[((prefix >> (59 - 5 * i)) & 31) as usize] as char)
        .collect()
}

fn normalize_short_id(input: &str) -> Option<String> {
    let mut normalized = String::with_capacity(SHORT_ID_LEN);
    for ch in input.chars().filter(|ch| *ch != '-' && !ch.is_whitespace()) {
        let ch = match ch.to_ascii_uppercase() {
            'I' | 'L' => '1',
            'O' => '0',
            ch => ch,
        };
        if normalized.len() == SHORT_ID_LEN || !ch.is_ascii() || !CROCKFORD.contains(&(ch as u8)) {
            return None;
        }
        normalized.push(ch);
    }
    (normalized.len() == SHORT_ID_LEN).then_some(normalized)
}

pub(in crate::messaging) fn is_short_id(input: &str) -> bool {
    normalize_short_id(input).is_some()
}

pub(super) fn resolve_id(hub: &Hub, input: &str, bot: Option<&str>) -> Result<String> {
    resolve_id_with(hub, input, bot, short_id)
}

fn resolve_id_with(
    hub: &Hub,
    input: &str,
    bot: Option<&str>,
    derive: impl Fn(&str) -> String,
) -> Result<String> {
    let normalized = normalize_short_id(input);
    if normalized.is_none() {
        if let Some(task) = hub.ext.store.task(input)? {
            return Ok(task.id);
        }
    }
    let mut message = format!("task '{input}' not found");
    if let Some(code) = normalized {
        // Include closed tasks of every age and all bots in collision detection.
        let mut matches = Vec::new();
        let mut nearby = Vec::new();
        let mut hidden = 0;
        hub.ext.store.scan_task_ids(|id, owner, title, open| {
            let candidate = derive(&id);
            let visible = bot.is_none_or(|bot| owner == bot);
            if candidate == code || id == input {
                if visible {
                    matches.push(id);
                } else {
                    hidden += 1;
                }
            } else if visible && open && nearby.len() < 3
                && candidate.bytes().zip(code.bytes()).filter(|(a, b)| a != b).count() == 1
            {
                let title: String = title.chars().take(60).collect();
                nearby.push(format!("{candidate} ({title})"));
            }
        })?;
        if matches.len() + hidden > 1 {
            let candidates = if matches.is_empty() {
                String::new()
            } else {
                format!(" Candidates: {}", matches.join(", "))
            };
            return Err(Error(StatusCode::CONFLICT, format!(
                "ambiguous task short ID '{code}'; use a full task ID.{candidates}"
            )));
        }
        if let Some(id) = matches.pop() {
            return Ok(id);
        }
        if !nearby.is_empty() {
            message.push_str(&format!(". Similar open tasks: {}", nearby.join(", ")));
        }
    }
    Err(Error(StatusCode::NOT_FOUND, message))
}

pub(super) fn resolve_owned_id(hub: &Hub, input: &str, bot: Option<&str>) -> Result<String> {
    let id = resolve_id(hub, input, bot)?;
    if let Some(bot) = bot {
        let task = hub.ext.store.task(&id)?
            .ok_or_else(|| Error(StatusCode::NOT_FOUND, "Task no longer exists".into()))?;
        if task.bot != bot {
            return Err(Error(StatusCode::FORBIDDEN, "Task belongs to another bot".into()));
        }
    }
    Ok(id)
}

pub(super) fn tool_task(task: TaskRecord) -> Value {
    let code = short_id(&task.id);
    let mut value = json!(task);
    value["short_id"] = json!(code);
    for key in ["dispatch_id", "session_title", "worktree_path"] {
        value[key] = value["payload"]["pa_dispatch"][key].clone();
    }
    value["runtime_status"] = value["payload"]["runtime_status"].clone();
    value
}

pub fn status_label(status: &str) -> &'static str {
    match BotTaskStatus::from_str(status) {
        Some(BotTaskStatus::Planned) => "计划中",
        Some(BotTaskStatus::InProgress) => "进行中",
        Some(BotTaskStatus::Waiting) => "等待中",
        Some(BotTaskStatus::NeedsUser) => "待你处理",
        Some(BotTaskStatus::Done) => "已完成",
        // Legacy default: cancelled (and unknown legacy labels).
        Some(BotTaskStatus::Cancelled) | None => "已取消",
    }
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields, default)]
pub(crate) struct SessionRef {
    pub(super) runtime: String,
    pub(super) session_id: String,
    /// Remote node hosting this session; kept in `payload["session_node_id"]`
    /// so the bot_tasks table and every old task row need zero migration.
    #[serde(default)]
    pub(super) node_id: Option<String>,
    #[serde(skip)]
    pub(super) created: Option<Value>,
    /// The creating tool already registered the child under its caller.
    #[serde(skip)]
    pub(super) relation_registered: bool,
}

fn remote_node<'a>(hub: &Hub, node: Option<&'a str>) -> Option<&'a str> {
    node.filter(|node| !hub.is_local_node(Some(node)))
}

impl SessionRef {
    pub(super) fn dispatched(hub: &Hub, outcome: &Value) -> Option<Self> {
        let created = &outcome["session"];
        let node = outcome["node_id"].as_str();
        let local = remote_node(hub, node).is_none();
        let session_id = if local {
            created["runtime_session_id"].as_str().filter(|id| !id.is_empty()).map(str::to_owned)
        } else {
            None
        }.or_else(|| super::orchestration_tools::session_id_from_created(created))?;
        Some(Self {
            runtime: if local { created["runtime"].as_str() } else { outcome["transport"].as_str() }
                .filter(|runtime| valid_id(runtime))
                .unwrap_or("gui").to_owned(),
            session_id,
            node_id: node.map(str::to_owned),
            created: local.then(|| created.clone()),
            relation_registered: false,
        })
    }
}

fn link_task_session(hub: &Hub, task: &TaskRecord, session: &SessionRef, remote: Option<&str>) -> Result<()> {
    let (_, roster) = bots::roster(hub)?;
    let Some(bot) = roster.bots.into_iter().find(|bot| bot.id == task.bot) else { return Ok(()) };
    let execution = session.created.as_ref().unwrap_or(&Value::Null);
    let Some(main) = bot.main_session else {
        if remote.is_none() && session.created.is_some() {
            bots::change(hub, bots::Change::Adopt { session: session.session_id.clone(), id: Some(bot.id) })?;
        }
        return Ok(());
    };
    session_tree::register_child_session(hub, session_tree::Link {
        child: &session.session_id,
        child_id: task.session_id,
        child_node_id: remote,
        parent: &main.session_id,
        parent_id: None,
        kind: "subtask",
        title: &task.title,
        agent: execution["agent"].as_str().filter(|agent| !agent.is_empty())
            .or_else(|| execution["backend_key"].as_str()),
        model: execution["model"].as_str(),
    }, Some(&bot.id))?;
    Ok(())
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields, default)]
pub(crate) struct Input {
    /// Set by the session tool dispatcher, never from partner JSON.
    #[serde(skip)]
    pub(super) decision_origin: Option<(String, Option<String>)>,
    pub(super) id: Option<String>,
    #[serde(skip)]
    pub(super) new_id: Option<String>,
    /// Only set after selecting a partner from the authenticated device roster.
    #[serde(skip)]
    pub(super) remote_partner: bool,
    #[serde(skip)]
    pub(super) dispatch: Option<Value>,
    #[serde(skip)]
    pub(super) user_initiated: bool,
    pub(super) bot: Option<String>,
    pub(super) kind: Option<String>,
    pub(super) title: Option<String>,
    pub(super) detail: Option<String>,
    pub(super) status: Option<String>,
    pub(super) reason: Option<String>,
    pub(super) note: Option<String>,
    #[serde(deserialize_with = "task_payload")]
    pub(super) payload: Option<Value>,
    /// Milliseconds; `0` clears it.
    pub(super) due: Option<u64>,
    pub(super) session: Option<SessionRef>,
    /// Drop the linked conversation.
    pub(super) unlink: bool,
    /// DAG prerequisites (task ids). Stored in `payload["depends_on"]`.
    #[serde(default)]
    pub(super) depends_on: Option<Vec<String>>,
    /// Inherit an existing trace instead of minting a new one.
    #[serde(default)]
    pub(super) trace_id: Option<String>,
    #[serde(default)]
    pub(super) parent_task_id: Option<String>,
}

fn task_payload<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Option<Value>, D::Error> {
    let mut payload = Option::<Value>::deserialize(deserializer)?;
    if let Some(payload) = payload.as_mut().and_then(Value::as_object_mut) {
        payload.remove("dispatch");
    }
    Ok(payload)
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Change {
    Upsert { task: Input },
    Delete { id: String },
    ApproveOnce { id: String },
    DraftWorktree { id: String },
    TrustCategoryL3 { id: String },
    IgnoreDemote { id: String },
    /// Approve a plan: its steps become tasks and the bot is told to start.
    Approve {
        id: String,
        #[serde(default)]
        note: String,
    },
    /// Turn down a plan or a drafted message; the bot is told why.
    Reject {
        id: String,
        #[serde(default)]
        note: String,
    },
}

pub(super) fn draft_outbound(hub: &Hub, bot: &bots::Bot, args: &Value) -> Result<Value> {
    let payload = &args["payload"];
    if payload["channel"] != "wecom" || payload["chat_id"].as_str().is_none_or(|id| id.trim().is_empty()) {
        return Err(bad("a WeCom draft requires a chat_id"));
    }
    let task = upsert(hub, Input {
        bot: Some(bot.id.clone()),
        kind: Some("outbound".into()),
        status: Some("needs_user".into()),
        title: args["title"].as_str().map(str::to_owned),
        detail: args["detail"].as_str().map(str::to_owned),
        payload: Some(payload.clone()),
        ..Default::default()
    })?;
    Ok(json!({ "task": task }))
}

fn bad(text: impl Into<String>) -> Error {
    Error(StatusCode::BAD_REQUEST, text.into())
}

fn text(value: Option<String>, max: usize, what: &str) -> Result<Option<String>> {
    match value {
        Some(v) if v.chars().count() > max => Err(bad(format!("{what}太长（最多 {max} 字）"))),
        other => Ok(other.map(|v| v.trim().to_owned())),
    }
}

const MAX_DEPENDENCIES: usize = 32;
const MAX_PAYLOAD_BYTES: usize = 16 * 1024;

/// Mints the end-to-end trace identity carried by every orchestration hop.
pub(super) fn new_trace_id() -> String {
    format!("trace-{}", uuid::Uuid::new_v4().simple())
}

pub(super) fn trace_id_for(task: &TaskRecord) -> Option<String> {
    task.payload["trace_id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
}

/// Merge additive keys into a task payload and persist them. Used by the
/// scheduler, remote watcher and policy gate so no SQLite column changes.
pub(super) fn patch_payload(hub: &Hub, id: &str, patch: Value) -> std::result::Result<(), String> {
    let Some(patch) = patch.as_object() else {
        return Err("payload patch must be an object".into());
    };
    let mut task = hub
        .ext
        .store
        .task(id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "task no longer exists".to_string())?;
    let obj = task
        .payload
        .as_object_mut()
        .ok_or_else(|| "task payload is not an object".to_string())?;
    for (key, value) in patch {
        obj.insert(key.clone(), value.clone());
    }
    if task.payload.to_string().len() > MAX_PAYLOAD_BYTES {
        return Err("task payload exceeds 16 KiB".into());
    }
    task.updated = crate::now_ms();
    hub.ext
        .store
        .save_task(&task)
        .map_err(|e| e.to_string())?;
    hub.ext.watches.changed(hub);
    Ok(())
}

/// `task id -> prerequisite ids`, read from the additive `payload["depends_on"]`.
pub(super) fn dependency_graph(hub: &Hub) -> std::collections::BTreeMap<String, Vec<String>> {
    view(hub, None)
        .unwrap_or_default()
        .into_iter()
        .map(|task| {
            let deps = task.payload["depends_on"]
                .as_array()
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|v| v.as_str().map(str::to_owned))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            (task.id, deps)
        })
        .collect()
}

/// Rejects self/cyclic dependencies before they ever reach the scheduler.
pub(super) fn validate_dependencies(
    graph: &std::collections::BTreeMap<String, Vec<String>>,
    task_id: &str,
    deps: &[String],
) -> std::result::Result<(), String> {
    if deps.len() > MAX_DEPENDENCIES {
        return Err(format!("depends_on 最多 {MAX_DEPENDENCIES} 项"));
    }
    if deps.iter().any(|d| d == task_id) {
        return Err("任务不能依赖自己".into());
    }
    if deps.iter().any(|d| d.is_empty() || d.len() > 160) {
        return Err("depends_on 里的任务 id 无效".into());
    }
    fn walks(
        from: &str,
        target: &str,
        graph: &std::collections::BTreeMap<String, Vec<String>>,
        seen: &mut std::collections::BTreeSet<String>,
    ) -> bool {
        if !seen.insert(from.to_owned()) {
            return false;
        }
        graph
            .get(from)
            .is_some_and(|next| next.iter().any(|id| id == target || walks(id, target, graph, seen)))
    }
    if deps.iter().any(|dep| walks(dep, task_id, graph, &mut Default::default())) {
        return Err("任务依赖成环了".into());
    }
    Ok(())
}

/// `Some(reason)` while a task is blocked; `None` once its DAG is satisfied.
pub(super) fn dependency_gate(
    hub: &Hub,
    deps: &[String],
) -> Option<String> {
    if deps.is_empty() {
        return None;
    }
    let all = view(hub, None).unwrap_or_default();
    let status = |id: &str| {
        all.iter()
            .find(|t| t.id == id)
            .map(|t| if t.status == "done" && t.payload["pa_dispatch"].is_object() && t.payload["pa_dispatch"]["review_verdict"] != "pass" { "pending_review" } else { t.status.as_str() })
            .unwrap_or("missing")
    };
    if let Some(cancelled) = deps.iter().find(|id| status(id) == BotTaskStatus::Cancelled.as_str()) {
        return Some(format!("前置任务 {cancelled} 已取消"));
    }
    let pending: Vec<&str> = deps
        .iter()
        .map(String::as_str)
        .filter(|id| status(id) != BotTaskStatus::Done.as_str())
        .collect();
    (!pending.is_empty()).then(|| format!("等待前置任务完成：{}", pending.join(", ")))
}

/// Keep `payload["dispatch"]["state"]` in sync with the DAG gate. Never touches
/// a queued/immediate dispatch request; the scheduler owns the retry loop.
fn sync_dependency_state(hub: &Hub, task: &mut TaskRecord) {
    let deps: Vec<String> = task.payload["depends_on"]
        .as_array()
        .map(|items| items.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect())
        .unwrap_or_default();
    if deps.is_empty() {
        return;
    }
    let state = task.payload["dispatch"]["state"].as_str().unwrap_or("");
    match dependency_gate(hub, &deps) {
        Some(reason) => {
            task.payload["dispatch"]["state"] = json!(kode_protocol::TaskDispatchState::Blocked.as_str());
            task.payload["dispatch"]["reason"] = json!(reason);
        }
        None if state == kode_protocol::TaskDispatchState::Blocked.as_str() => {
            let queued = task.payload["dispatch"]["request"].is_object();
            task.payload["dispatch"]["state"] = json!(if queued {
                kode_protocol::TaskDispatchState::Queued.as_str()
            } else {
                kode_protocol::TaskDispatchState::Immediate.as_str()
            });
            if let Some(obj) = task.payload["dispatch"].as_object_mut() {
                obj.remove("reason");
            }
        }
        None => {}
    }
}

/// Ensure a task has a stable trace id, inheriting one when explicitly given.
fn ensure_trace(task: &mut TaskRecord, inherited: Option<&str>, parent: Option<&str>) {
    if trace_id_for(task).is_none() {
        task.payload["trace_id"] = json!(inherited.filter(|s| !s.is_empty()).map(str::to_owned).unwrap_or_else(new_trace_id));
    }
    if let Some(parent) = parent.filter(|s| !s.is_empty()) {
        task.payload["parent_task_id"] = json!(parent);
    }
}

pub(super) fn upsert(hub: &Hub, input: Input) -> Result<TaskRecord> {
    if input.payload.as_ref().is_some_and(|payload| payload.get("workspace_access").is_some()) {
        return Err(bad("工作区权限申请须通过专用工具提交"));
    }
    if input.kind.as_deref() == Some("proposal")
        || input.id.as_ref().map(|id| hub.ext.store.task(id)).transpose()?.flatten().is_some_and(|task| task.kind == "proposal")
    {
        return Err(bad("Proposals require the dedicated submission or review action"));
    }
    save_task_input(hub, input)
}

pub(super) fn save_task_input(hub: &Hub, input: Input) -> Result<TaskRecord> {
    let store = &hub.ext.store;
    let now = crate::now_ms();
    if let Some(bot) = input.bot.as_deref() {
        crate::messaging::bots::require_explicit_id(bot)?;
    }
    let mut task = match &input.id {
        Some(id) => store.task(id)?.ok_or_else(|| Error(StatusCode::NOT_FOUND, "这个任务已不存在".into()))?,
        None => {
            let bot = input.bot.clone().ok_or_else(|| bad("新任务要指定伙伴"))?;
            let bot = if input.remote_partner { bot } else {
                crate::messaging::bots::resolve(hub, &bot).map_err(|e| Error(StatusCode::NOT_FOUND, e.to_string()))?.0.id
            };
            if store.tasks(Some(&bot), u64::MAX)?.len() >= MAX_OPEN {
                return Err(bad(format!("一个伙伴最多同时跟踪 {MAX_OPEN} 个未完成的任务")));
            }
            TaskRecord {
                id: input.new_id.unwrap_or_else(|| format!("task-{}", uuid::Uuid::new_v4().simple())),
                bot,
                kind: BotTaskKind::Task.as_str().into(),
                title: String::new(),
                detail: String::new(),
                status: BotTaskStatus::Planned.as_str().into(),
                reason: String::new(),
                payload: json!({}),
                session_id: None,
                session_uuid: None,
                due: None,
                nudged: 0,
                last_activity: now,
                created: now,
                updated: now,
                closed: None,
            }
        }
    };
    let before = task.clone();
    if task.payload["workspace_access"].is_object() {
        return Err(bad("工作区权限申请只能通过审批处理"));
    }
    if input.id.is_some() && input.bot.as_deref().is_some_and(|bot| bot != task.bot) {
        return Err(bad("任务不能换给别的伙伴"));
    }
    if let Some(kind) = input.kind.filter(|k| *k != task.kind) {
        if input.id.is_some() || !KINDS.contains(&kind.as_str()) {
            return Err(bad("任务类型无效"));
        }
        task.kind = kind;
    }
    if let Some(title) = text(input.title, 200, "标题")? {
        task.title = title;
    }
    if task.title.is_empty() {
        return Err(bad("任务需要标题"));
    }
    if let Some(detail) = text(input.detail, 8000, "说明")? {
        task.detail = detail;
    }
    let original_reason = task.reason.clone();
    let reason_supplied = input.reason.is_some();
    let decision_note = input.note.as_deref().or(input.reason.as_deref()).map(str::trim).unwrap_or("").chars().take(500).collect::<String>();
    if let Some(reason) = text(input.reason, 500, "原因")? {
        task.reason = reason;
    }
    if let Some(mut payload) = input.payload {
        if !payload.is_object() || payload.to_string().len() > 16 * 1024 {
            return Err(bad("payload 必须是 16 KiB 以内的对象"));
        }
        if let Some(runtime) = task.payload.get("session_runtime").cloned() {
            payload["session_runtime"] = runtime;
        }
        // Orchestration state is additive and owned by the scheduler / watcher;
        // a plain `bot_task_update` payload must never clobber it.
        for key in ["pa_dispatch", "pa_review_rejected", "pa_review_rejections", "session_node_id", "remote_cursor_seq", "trace_id", "parent_task_id", "depends_on", "dispatch", "pending_action", "step_up"] {
            if let Some(value) = task.payload.get(key).cloned() {
                payload[key] = value;
            }
        }
        task.payload = payload;
    }
    if let Some((source, cwd)) = input.decision_origin {
        task.payload["source_session_id"] = json!(source);
        task.payload["source_workspace"] = json!(cwd);
    }
    if let Some(dispatch) = input.dispatch {
        if dispatch["intent"] == true && dispatch["pinned"] != true
            && dispatch.to_string().len() > MAX_PAYLOAD_BYTES
        {
            return Err(bad("Dispatch intent exceeds 16 KiB"));
        }
        task.payload["dispatch"] = dispatch;
    }
    if let Some(deps) = input.depends_on {
        let deps = deps.iter()
            .map(|id| resolve_id(hub, id.trim(), Some(&task.bot)))
            .collect::<Result<Vec<_>>>()?;
        validate_dependencies(&dependency_graph(hub), &task.id, &deps).map_err(bad)?;
        task.payload["depends_on"] = json!(deps);
    }
    // Existing full parent references can point to tasks on other nodes.
    let parent = input.parent_task_id.map(|id| {
        if is_short_id(&id) {
            resolve_id(hub, &id, Some(&task.bot))
        } else {
            Ok(id)
        }
    }).transpose()?;
    ensure_trace(&mut task, input.trace_id.as_deref(), parent.as_deref());
    if let Some(due) = input.due {
        task.due = (due > 0).then_some(due);
    }
    if input.unlink {
        task.session_id = None;
        task.session_uuid = None;
        if let Some(payload) = task.payload.as_object_mut() {
            payload.remove("session_runtime");
            payload.remove("session_node_id");
            payload.remove("remote_cursor_seq");
        }
    }
    if let Some(mut session) = input.session {
        if !crate::messaging::model::valid_id(&session.runtime) || session.session_id.is_empty() || session.session_id.len() > 160 {
            return Err(bad("要关联的会话无效"));
        }
        let remote = remote_node(hub, session.node_id.as_deref());
        task.session_id = if remote.is_some() {
            None
        } else if let Some(id) = session.created.as_ref().and_then(|dto| dto["id"].as_u64()) {
            Some(id)
        } else {
            hub.ctx.upgrade().and_then(|ctx| {
                let snapshots = ctx.runtimes.shared_identities();
                let index = hub.store.document("dsh-session-index")
                    .map(|d| d["value"].clone()).unwrap_or_default();
                let aliases = crate::messaging::bot_prompt::build_session_aliases(&index, &snapshots);
                let expanded = crate::messaging::bot_prompt::expand_session_key(&session.session_id, &aliases);
                let id = session.session_id.parse::<u64>().ok().filter(|id| ctx.runtimes.contains(*id))
                    .or_else(|| ctx.runtimes.resolve_any(&session.runtime, &session.session_id, &expanded))?;
                if let Some(dto) = ctx.runtimes.snapshot(id) {
                    if let Some(key) = dto["runtime_session_id"].as_str().filter(|key| valid_id(key)) {
                        session.session_id = key.to_owned();
                    }
                }
                Some(id)
            })
        };
        task.payload["session_runtime"] = json!(session.runtime);
        if let Some(node) = remote {
            task.payload["session_node_id"] = json!(node);
        } else if let Some(payload) = task.payload.as_object_mut() {
            payload.remove("session_node_id");
            payload.remove("remote_cursor_seq");
        }
        if !session.relation_registered {
            link_task_session(hub, &task, &session, remote)?;
        }
        task.session_uuid = Some(session.session_id);
        task.last_activity = now;
        if task.status == BotTaskStatus::Planned.as_str() && input.status.is_none() {
            task.status = BotTaskStatus::InProgress.as_str().into();
        }
    }
    let was = task.status.clone();
    if let Some(status) = input.status {
        if !STATUSES.contains(&status.as_str()) {
            return Err(bad(format!("状态只能是 {}", STATUSES.join(", "))));
        }
        task.status = status;
    }
    if was != BotTaskStatus::InProgress.as_str() && task.status == BotTaskStatus::InProgress.as_str() {
        // Accepting a waiting task starts a fresh work window; an old linked
        // session must not trip the stall reminder right after the decision.
        task.last_activity = now;
        task.nudged = now;
    }
    if task.status == BotTaskStatus::NeedsUser.as_str() && was != task.status {
        task.nudged = now;
    }
    let is_user_decision = input.user_initiated
        && task.kind == BotTaskKind::Task.as_str()
        && was == BotTaskStatus::NeedsUser.as_str()
        && (task.status == BotTaskStatus::InProgress.as_str()
            || task.status == BotTaskStatus::Cancelled.as_str());
    if is_user_decision && reason_supplied && task.reason.trim().is_empty() {
        // Older clients sent an empty reason when accepting a task. Preserve
        // the context that explained why the task was waiting.
        task.reason = original_reason;
    }
    let was_closed = task.closed.is_some();
    task.closed = match (task.status.as_str(), task.closed) {
        ("done" | "cancelled", Some(at)) => Some(at),
        ("done" | "cancelled", None) => Some(now),
        _ => None,
    };
    sync_dependency_state(hub, &mut task);
    task.updated = now;
    store.save_task(&task)?;
    if task.status == "cancelled" && was != task.status {
        super::pa_dispatch::block_dependents(hub, &task.id, "取消");
    }
    if matches!(task.status.as_str(), "done" | "cancelled") {
        hub.store.lifecycle_wake.send_replace(());
        if let Err(error) = crate::messaging::session_lifecycle::note_task_finished(hub, task.session_uuid.as_deref(), task.session_id) {
            tracing::debug!(%error, "task completion signal skipped");
        }
        if !was_closed || was != task.status {
            crate::messaging::session_lifecycle::forget_restart_intent(
                hub,
                task.session_uuid.as_deref(),
                task.session_id,
                &format!("restart.forget.{}.{now}", task.id),
            );
        }
    }
    if was != task.status && matches!(task.status.as_str(), "waiting" | "failed") {
        super::pa_proxy::proactive::task_blocked(hub, &task);
    }
    // A partner that supplies new evidence while staying in needs_user changes
    // the fingerprint too: re-arm the returned PA review instead of letting the
    // owner wake up to a stale needs_user_remind.
    let fingerprint_changed = super::pa_proxy::content_fingerprint(&before)
        != super::pa_proxy::content_fingerprint(&task);
    if (was != task.status || input.id.is_none() || task.payload["decision"].is_object() || fingerprint_changed)
        && matches!(task.status.as_str(), "needs_user" | "done")
        && super::pa_proxy::route(hub, &task).unwrap_or_else(|error| {
            tracing::warn!(reason=%error.1, "PA route unavailable, retaining owner inbox"); false
        }) {
        hub.ext.watches.changed(hub);
        return Ok(store.task(&task.id)?.unwrap_or(task));
    }
    if task.status == BotTaskStatus::Done.as_str() && was != task.status && task.kind != "proposal" {
        if let Err(error) = super::pa_audit::board_done(hub, &task) {
            tracing::warn!(%error, "could not queue PA board review");
        }
        let report = task.session_id.and_then(|id| store.last_final_message(id).ok().flatten());
        let body = report.as_ref().and_then(|msg| msg["text"].as_str()).filter(|text| !text.trim().is_empty())
            .or_else(|| (!task.reason.trim().is_empty()).then_some(task.reason.as_str()))
            .unwrap_or(&task.title);
        let key = format!("task.{}.done.{now}", task.id);
        attention::notify(hub, &task.bot, &key, "任务完成", body, "success", task.session_id, Some(&task.title));
    }
    if task.status == BotTaskStatus::NeedsUser.as_str()
        && (was != BotTaskStatus::NeedsUser.as_str() || input.id.is_none())
    {
        let key = format!("task.{}.needs_user.{now}", task.id);
        let body = task.payload["workspace_access"]["reason"].as_str().unwrap_or(&task.title);
        attention::notify(hub, &task.bot, &key, "任务需要确认", body, "warning", task.session_id, Some(&task.title));
    }
    let accepted = task.status == BotTaskStatus::InProgress.as_str();
    if is_user_decision {
        let note = if decision_note.is_empty() {
            String::new()
        } else {
            format!("用户备注：{decision_note}\n")
        };
        let message = if accepted {
            format!(
                "【用户已同意 · {}】{note}任务已进入进行中。\n请继续推进（task_id={}）：需要别的会话做的，用 kode_sessions_create 派发并填上对应 task_id；完成后用 bot_task_update 更新状态并向用户汇报{USER_REPLY_TASK_HINT}。",
                task.title, short_id(&task.id)
            )
        } else {
            format!(
                "【用户已拒绝 · {}】{note}任务已取消。\n请按用户意见调整（task_id={}）；需要的话重新提出计划或与用户确认{USER_REPLY_TASK_HINT}。",
                task.title, short_id(&task.id)
            )
        };
        attention::post_to_main(
            hub,
            &task.bot,
            message,
            format!("task.{}.user_decision.{}.{}", task.id, task.status, now),
            None,
        );
    }
    hub.ext.watches.changed(hub);
    Ok(task)
}

fn approve(hub: &Hub, id: &str, note: &str, approved: bool) -> Result<TaskRecord> {
    let _gate = hub.ext.approval_gate.lock();
    approve_locked(hub, id, note, approved, true)
}

pub(super) fn approve_locked(hub:&Hub,id:&str,note:&str,approved:bool,owner:bool)->Result<TaskRecord> {
    let store = &hub.ext.store;
    let mut task = store.task(id)?.ok_or_else(|| Error(StatusCode::NOT_FOUND, "这个任务已不存在".into()))?;
    if task.kind == "proposal" {
        return Err(bad("Use a dedicated proposal review action"));
    }
    if task.status != BotTaskStatus::NeedsUser.as_str() {
        return Err(bad("这件事已经处理过了"));
    }
    let note = note.trim().chars().take(2000).collect::<String>();
    let said = if !owner { format!("PA policy: {note}\n") } else if note.is_empty() { String::new() } else { format!("用户说：{note}\n") };
    let now = crate::now_ms();
    let original = task.clone();
    let mut message = if task.kind == BotTaskKind::Plan.as_str() && task.payload["workspace_access"].is_object() {
        let access = &task.payload["workspace_access"];
        let outcome = if approved {
            let action = access["action"].as_str().ok_or_else(|| bad("missing workspace action"))?;
            let paths = |key: &str| serde_json::from_value::<Vec<String>>(access[key].clone())
                .map_err(|err| bad(err.to_string()));
            let mut requested = paths("requested")?;
            if action != "remove" {
                if let Some(url) = access["git_url"].as_str() {
                    let target = requested.first().filter(|_| action == "add" && requested.len() == 1)
                        .ok_or_else(|| bad("invalid Git checkout request"))?;
                    if let Err(error) = super::workspace_clone::checkout(url, std::path::Path::new(target)) {
                        task.reason = error.to_string();
                        task.updated = crate::now_ms();
                        store.save_task(&task)?;
                        hub.ext.watches.changed(hub);
                        return Err(bad(task.reason));
                    }
                }
                for path in &mut requested {
                    if owner && access["pending_dispatch"].is_object() {
                        let target = super::pa_dispatch::approval_path(path)?;
                        if target != std::path::Path::new(path) {
                            return Err(bad("工作目录在审批期间发生变化"));
                        }
                        if !target.is_dir() {
                            std::fs::create_dir_all(&target).map_err(|error| bad(error.to_string()))?;
                        }
                        if target.canonicalize().ok().as_ref() != Some(&target) {
                            return Err(bad("工作目录在审批期间发生变化"));
                        }
                    }
                    *path = super::super::workspaces::canonical(path).map_err(|err| bad(err.to_string()))?;
                }
            }
            let registration = access["register_workspace"].as_bool().unwrap_or(true)
                .then(|| super::super::workspaces::Registration { title: access["name"].as_str() });
            super::super::bots::apply_workspace_change(hub, &task.bot, action, &requested, &paths("prev")?, registration)
                .map_err(|err| bad(err.to_string()))?;
            task.status = BotTaskStatus::Done.as_str().into();
            "工作区权限已批准"
        } else {
            task.status = BotTaskStatus::Cancelled.as_str().into();
            "工作区权限申请未获批准"
        };
        task.reason = if note.is_empty() { outcome.into() } else { note.clone() };
        format!("【{outcome} · {}】{said}", access["action"].as_str().unwrap_or_default())
    } else if approved {
        if task.kind != BotTaskKind::Plan.as_str() {
            return Err(bad("只有计划可以在这里批准"));
        }
        let mut created = vec![];
        for step in task.payload["steps"].as_array().cloned().unwrap_or_default().iter().take(20) {
            let title: String = step["title"].as_str().unwrap_or_default().trim().chars().take(200).collect();
            if title.is_empty() {
                continue;
            }
            let detail: String = step["detail"].as_str().unwrap_or_default().chars().take(8000).collect();
            let detail_preview: String = detail.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(180).collect();
            let depends_on: Option<Vec<String>> = step["depends_on"].as_array().map(|items| {
                items.iter().filter_map(|v| v.as_str().map(str::to_owned)).take(MAX_DEPENDENCIES).collect()
            });
            let step = upsert(hub, Input { bot: Some(task.bot.clone()), title: Some(title.clone()), detail: Some(detail), depends_on, trace_id: trace_id_for(&task), parent_task_id: Some(task.id.clone()), ..Default::default() })?;
            created.push(format!(
                "- {}（task_id={}）{}",
                title,
                short_id(&step.id),
                if detail_preview.is_empty() { String::new() } else { format!("\n  {detail_preview}") }
            ));
        }
        task.status = BotTaskStatus::Done.as_str().into();
        task.reason = "已批准".into();
        format!(
            "【计划已批准 · {}】{said}任务板上已建好这些任务：\n{}\n请按顺序推进：需要别的会话做的，用 kode_sessions_create 派发并填上对应 task_id；随时用 bot_task_update 更新状态，完成后向用户汇报{USER_REPLY_TASK_HINT}。",
            task.title,
            created.join("\n")
        )
    } else {
        task.status = BotTaskStatus::Cancelled.as_str().into();
        task.reason = if note.is_empty() { "用户没有同意".into() } else { note.clone() };
        let what = if task.kind == BotTaskKind::Outbound.as_str() { "你起草的消息没有发送" } else { "这个计划没有被批准" };
        if task.payload["pending_action"].is_object() {
            task.payload["pending_action"]["approved"] = json!(false);
        }
        format!("【{what} · {}】{said}请按用户的意见调整；需要的话重新起草或重新提出计划{USER_REPLY_TASK_HINT}。", task.title)
    };
    // A policy step-up approval releases the exact recorded action (never a
    // re-typed one); the bot re-issues the tool and the gate sees `approved`.
    if approved && task.payload["pending_action"].is_object() {
        task.payload["pending_action"]["approved"] = json!(true);
        let op = task.payload["pending_action"]["op"].as_str().unwrap_or("操作");
        let node = task.payload["pending_action"]["node_id"].as_str().unwrap_or("本机");
        let step_up = task.payload["step_up"].as_str().filter(|s| !s.is_empty());
        message.push_str(&format!(
            "\n【分级审批已放行】{op}（节点：{node}）已获批准{}，请带上 approval_id={} 用原来的工具与参数重新发起；策略仍会按设备 × 仓库 × 动作收紧。",
            step_up.map(|s| format!("，并完成 {s} 二次确认")).unwrap_or_default(),
            task.id
        ));
    }
    task.closed = Some(now);
    task.updated = now;
    store.save_task(&task)?;
    if owner && approved && original.payload["workspace_access"]["pending_dispatch"].is_object() {
        super::pa_dispatch::resume_workspace_dispatch(hub, &original.id, original.payload["workspace_access"]["pending_dispatch"].clone())?;
    }
    if owner && original.kind == "plan" {
        let kind = if original.payload["workspace_access"].is_object() { "workspace_access_decided" }
            else if approved { "plan_approved" } else { "plan_rejected" };
        super::pa_decision_journal::record(hub, &original, kind, if approved { "approve" } else { "reject" }, &note);
    }
    crate::messaging::session_lifecycle::forget_restart_intent(
        hub,
        task.session_uuid.as_deref(),
        task.session_id,
        &format!("restart.forget.{}.{now}", task.id),
    );
    attention::post_to_main(hub, &task.bot, message, format!("task.{}.{}", task.id, task.status), None);
    hub.ext.watches.changed(hub);
    Ok(task)
}

/// Stable per-event idempotency key: a task, what happened, and the child's
/// turn (or the durable event seq when no turn id exists). Millisecond clocks
/// made every replay a new key, so the same completion was typed in twice.
fn notice_key(task: &TaskRecord, topic: &str, payload: &Value, seq: u64) -> String {
    let stable = payload["turn_id"].as_str().filter(|s| !s.is_empty()).map(str::to_owned).unwrap_or_else(|| seq.to_string());
    format!("task.{}.{topic}.{stable}", task.id)
}

/// A turn, a question or an exit of a conversation doing a task.
pub(super) fn observe(hub: &Hub, session: u64, topic: &str, payload: &Value, seq: u64) {
    if !matches!(topic, "session.turn_completed" | "session.awaiting" | "session.awaiting_cleared" | "session.resume_failed" | "session.exited") {
        return;
    }
    let store = &hub.ext.store;
    let Ok(tasks) = store.tasks_by_session(session) else { return };
    if tasks.is_empty() {
        return;
    }
    let title = hub.ctx.upgrade().and_then(|ctx| ctx.runtimes.snapshot(session)).and_then(|dto| dto["title"].as_str().map(str::to_owned)).unwrap_or_else(|| "执行会话".into());
    for mut task in tasks {
        if task.kind != BotTaskKind::Task.as_str() {
            continue;
        }
        let now = crate::now_ms();
        let previous_activity = task.last_activity;
        task.last_activity = now;
        let said = |p: &Value| p["final_message"]["text"].as_str().unwrap_or_default().chars().take(1500).collect::<String>();
        let resume_failed = topic == "session.resume_failed"
            || (topic == "session.turn_completed"
                && payload["outcome"] == "interrupted"
                && payload["reason"] == "resume_failed");
        let mut message = match topic {
            "session.awaiting" => {
                let asked = payload["summary"].as_str().unwrap_or_default();
                task.status = BotTaskStatus::NeedsUser.as_str().into();
                task.reason = format!("等待人工确认: {asked}");
                task.payload["runtime_status"]["asked"] = json!(1);
                task.payload["runtime_status"]["asked_summary"] = json!(asked);
                Some(format!("【任务 · {}】执行它的会话「{title}」在等人处理：{asked}\n能直接回答的，用 kode_sessions_send 回复它；需要用户决定的，用 bot_task_update 把任务标为 needs_user 并说明，再告诉用户{USER_REPLY_TASK_HINT}。", task.title))
            }
            "session.awaiting_cleared" if task.status == BotTaskStatus::Waiting.as_str()
                || (task.status == BotTaskStatus::NeedsUser.as_str() && task.reason.starts_with("等待人工确认: ")) => {
                task.status = BotTaskStatus::InProgress.as_str().into();
                task.reason.clear();
                task.payload["runtime_status"]["asked"] = json!(0);
                task.payload["runtime_status"]["asked_summary"] = Value::Null;
                None
            }
            "session.turn_completed" if payload["outcome"] == "error" => {
                task.status = BotTaskStatus::Waiting.as_str().into();
                let error: String = payload["error"].as_str().unwrap_or("原因未知").chars().take(1000).collect();
                task.reason = format!("「{title}」执行失败：{error}");
                Some(format!("【任务受阻 · {}】{}", task.title, task.reason))
            }
            "session.turn_completed" if payload["outcome"] == "idle" && !said(payload).trim().is_empty() => Some(format!(
                "【任务 · {}】执行它的会话「{title}」完成了一轮，它说：\n{}\n请核对：完成了就用 bot_task_update 标为 done 并向用户汇报结论{USER_REPLY_TASK_HINT}；没完成就继续跟进。",
                task.title,
                said(payload)
            )),
            "session.exited" => {
                task.status = BotTaskStatus::Waiting.as_str().into();
                task.reason = format!("「{title}」已结束");
                let last = store.last_final_message(session).ok().flatten().and_then(|m| m["text"].as_str().map(|t| t.chars().take(1500).collect::<String>())).unwrap_or_default();
                Some(format!("【任务 · {}】执行它的会话「{title}」已经结束。{}\n请判断任务是否完成并更新状态；没完成的话重新派发或告诉用户{USER_REPLY_TASK_HINT}。", task.title, if last.is_empty() { String::new() } else { format!("它最后说：\n{last}\n") }))
            }
            _ => None,
        };
        if resume_failed {
            task.status = BotTaskStatus::Waiting.as_str().into();
            task.reason = format!("「{title}」续跑失败");
            let error = payload["error"].as_str().unwrap_or("原因未知");
            message = Some(format!(
                "【任务 · {}】应用重启后续跑失败：无法让执行它的会话「{title}」继续：{error}\nKode 已记录这次失败；可以先用 kode_sessions_send 让它继续，或重新派发、自行接手；确认后就更新任务状态。",
                task.title
            ));
        }
        let key = if resume_failed {
            let fingerprint = payload["fingerprint"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    super::store::digest(payload["error"].as_str().unwrap_or_default())[..16].to_owned()
                });
            let attempt = payload["attempt"].as_u64().unwrap_or_else(|| {
                if topic == "session.resume_failed" {
                    0
                } else {
                    payload["turn_id"]
                        .as_str()
                        .filter(|turn| !turn.is_empty())
                        .and_then(|turn| turn.rsplit(':').next())
                        .and_then(|turn| turn.parse::<u64>().ok())
                        .unwrap_or(seq)
                }
            });
            format!("task.{}.resume.{fingerprint}.{attempt}", task.id)
        } else {
            notice_key(&task, topic, payload, seq)
        };
        if topic == "session.turn_completed" && payload["outcome"] == "idle" {
            // A child that already sent its own conclusion with
            // `kode_sessions_send` does not need the board to echo it. Only
            // completion notices are suppressed: questions, exits, overdue
            // and stalled reminders still reach the main conversation.
            let turn_start = payload["turn_id"]
                .as_str()
                .and_then(|turn| turn.rsplit(':').next())
                .and_then(|ts| ts.parse::<u64>().ok())
                .unwrap_or(previous_activity);
            if super::relay::reported_to_main(hub, &task.bot, session, turn_start) {
                message = None;
            }
            // A `waiting` task still sees turns (a session can resume), so do
            // not blanket-suppress it; only the same turn replayed across a
            // restart would be a duplicate. A new turn has a new key.
            if task.payload["last_completion_key"] == json!(key) {
                message = None;
            } else if message.is_some() {
                if !task.payload.is_object() {
                    task.payload = json!({});
                }
                task.payload["last_completion_key"] = json!(key);
            }
        }
        task.updated = now;
        let dispatch = task.payload["pa_dispatch"]["dispatch_id"].as_str();
        if dispatch.is_some() && topic == "session.turn_completed" && payload["outcome"] == "idle" && message.is_some() {
            task.reason = format!("已完成待验收：{}", said(payload));
        }
        if let Err(error) = store.save_task(&task) {
            tracing::warn!(%error, task_id = %task.id, "could not persist task runtime update");
            continue;
        }
        if let Some(message) = message {
            if dispatch.is_some() || (topic == "session.awaiting"
                && super::pa_decision_journal::public_scope(hub, &task).is_some())
            {
                super::publish_pa_event(hub, "pa.notification", json!({
                    "dispatch_id": dispatch, "task_id": task.id, "title": task.title,
                    "status": task.status, "reason": task.reason, "event_id": key,
                }));
            }
            attention::post_to_main(hub, &task.bot, message, key, Some((session, task.session_uuid.clone())));
        }
    }
    hub.ext.watches.changed(hub);
}

/// Rewrite old dispatch edges in storage once their local runtime identity is known.
fn migrate_local_dispatch_links(hub: &Hub, snapshots: &[Value]) {
    const MIGRATION: &str = "local_dispatch_links_version";
    if hub.ext.store.state(MIGRATION).ok().flatten().as_ref() == Some(&json!(2)) {
        return;
    }
    let legacy_id = |key: &str, row: &Value| {
        let node = row["child_node_id"].as_str()?;
        let (key_node, id) = key.rsplit_once(':')?;
        if !hub.is_local_node(Some(node)) || !hub.is_local_node(Some(key_node))
            || row["kind"] != "subtask" || !row["child_id"].is_null()
        {
            return None;
        }
        id.parse::<u64>().ok()
    };
    session_tree::edit_links(&hub.store, |links| {
        let legacy: Vec<_> = links.iter().filter_map(|(key, row)| {
            let id = legacy_id(key, row)?;
            Some((key.clone(), id, row.clone()))
        }).collect();
        if legacy.is_empty() {
            return false;
        }
        let Ok((_, roster)) = bots::roster(hub) else { return false };
        let mut changed = false;
        for (key, id, mut row) in legacy {
            let Some(dto) = snapshots.iter().find(|snapshot| snapshot["local_id"] == id).map(|snapshot| &snapshot["dto"]) else { continue };
            let Some(child) = dto["runtime_session_id"].as_str().filter(|key| valid_id(key)) else { continue };
            if row["parent"] == child {
                continue;
            }
            if !links.contains_key(child) {
                if let Some(bot) = roster.bots.iter().find(|bot| bot.main_session.as_ref().is_some_and(|main| row["parent"] == main.session_id)) {
                    if !roster.adopted.contains_key(child) {
                        if let Err(error) = bots::change(hub, bots::Change::Adopt {
                            session: child.to_owned(), id: Some(bot.id.clone()),
                        }) {
                            tracing::warn!(%error, child, "could not adopt migrated dispatch session");
                            continue;
                        }
                    }
                }
                row.as_object_mut().expect("legacy link is an object").remove("child_node_id");
                row["child_id"] = json!(id);
                if let Some(agent) = dto["agent"].as_str().filter(|agent| !agent.is_empty()).or_else(|| dto["backend_key"].as_str()) {
                    row["agent"] = json!(agent);
                }
                if let Some(model) = dto["model"].as_str() {
                    row["model"] = json!(model);
                }
                links.insert(child.to_owned(), row);
            }
            links.remove(&key);
            changed = true;
        }
        changed
    });
    if hub.store.document(session_tree::DOCUMENT).ok().is_some_and(|doc| {
        !doc["value"]["links"].as_object().into_iter().flatten().any(|(key, row)| legacy_id(key, row).is_some())
    }) {
        if let Err(error) = hub.ext.store.set_state(MIGRATION, &json!(2)) {
            tracing::warn!(%error, "could not save dispatch migration version");
        }
    }
}

fn reminder_at(status: &str, since: u64, now: u64) -> Option<u64> {
    if status != BotTaskStatus::NeedsUser.as_str() {
        return None;
    }
    let intervals = now.saturating_sub(since) / NEEDS_USER_REMIND_MS;
    (intervals > 0).then_some(since + intervals * NEEDS_USER_REMIND_MS)
}

/// Raise tasks that ran past their due time or whose conversation went quiet.
pub(super) fn check(hub: &Hub, now: u64) {
    let store = &hub.ext.store;
    let Ok(tasks) = store.tasks(None, u64::MAX) else { return };
    let ctx = hub.ctx.upgrade();
    let snapshots = ctx.as_ref().map(|ctx| ctx.runtimes.shared_identities());
    if let Some(snapshots) = snapshots.as_ref() {
        migrate_local_dispatch_links(hub, snapshots);
    }
    let aliases = snapshots.as_ref().map(|snapshots| {
        let index = hub
            .store
            .document("dsh-session-index")
            .map(|d| d["value"].clone())
            .unwrap_or_default();
        crate::messaging::bot_prompt::build_session_aliases(&index, snapshots)
    });
    for mut task in tasks.into_iter().filter(|t| t.kind == BotTaskKind::Task.as_str()) {
        if let Some(dto) = task.session_id.and_then(|id| ctx.as_ref()?.runtimes.snapshot(id)) {
            sync_running_tool(hub, &mut task, &dto, now);
        }
        if task.session_uuid.is_none() && task.payload["dispatch"]["intent"] == true
            && task.payload["dispatch"]["state"] != kode_protocol::TaskDispatchState::Dispatched.as_str()
        {
            let receipt = &task.payload["dispatch"]["receipt"];
            if receipt.is_object() {
                if let Err(error) = super::scheduler::apply_dispatched(hub, &task, receipt, true) {
                    tracing::warn!(%error, task_id = %task.id, "could not bind dispatch receipt");
                }
                continue;
            }
        }
        if task.payload["session_node_id"].as_str().is_some_and(|node| hub.is_local_node(Some(node))) {
            let public_id = task.session_uuid.as_deref().and_then(|key| key.parse::<u64>().ok());
            let identity = public_id.zip(snapshots.as_ref()).and_then(|(id, snapshots)| {
                snapshots.iter().find(|snapshot| snapshot["local_id"] == id).map(|snapshot| (id, &snapshot["dto"]))
            });
            if let Some((id, dto)) = identity {
                if let (Some(key), Some(runtime)) = (dto["runtime_session_id"].as_str(), dto["runtime"].as_str()) {
                    task.session_uuid = Some(key.to_owned());
                    task.session_id = Some(id);
                    task.payload["session_runtime"] = json!(runtime);
                    let payload = task.payload.as_object_mut().expect("legacy task payload is an object");
                    payload.remove("session_node_id");
                    payload.remove("remote_cursor_seq");
                    let _ = store.save_task(&task);
                }
            }
        }
        let provisional_id = task.session_uuid.as_deref().and_then(|key| {
            key.strip_prefix("kode:runtime:gui:").unwrap_or(key).parse::<u64>().ok()
        });
        if (task.session_id.is_none() || provisional_id.is_some())
            && remote_node(hub, task.payload["session_node_id"].as_str()).is_none()
        {
            let found = task.session_uuid.as_deref()
                .zip(task.payload["session_runtime"].as_str())
                .zip(ctx.as_ref())
                .zip(aliases.as_ref())
                .and_then(|(((key, runtime), ctx), aliases)| {
                    let expanded = crate::messaging::bot_prompt::expand_session_key(key, aliases);
                    let id = task.session_id.or(provisional_id).filter(|id| ctx.runtimes.contains(*id))
                        .or_else(|| ctx.runtimes.resolve_any(runtime, key, &expanded))?;
                    let dto = ctx.runtimes.snapshot(id)?;
                    let canonical = dto["runtime_session_id"].as_str().filter(|key| valid_id(key))?.to_owned();
                    (task.session_id != Some(id) || key != canonical).then_some((id, key, canonical, dto))
                });
            if let Some((id, key, canonical, dto)) = found {
                if let Err(error) = session_tree::set_child_identity(hub, key, &canonical, id, Some(&dto)) {
                    tracing::warn!(%error, task_id = %task.id, "could not resolve delayed child session identity");
                    continue;
                }
                task.session_id = Some(id);
                task.last_activity = now;
                task.session_uuid = Some(canonical);
                let _ = store.save_task(&task);
            }
        }
        let overdue = task.due.is_some_and(|due| due <= now && task.nudged < due);
        let stalled = task.status == BotTaskStatus::InProgress.as_str() && task.session_id.is_some() && now.saturating_sub(task.last_activity) >= STALL_MS && now.saturating_sub(task.nudged) >= STALL_MS;
        let since = if task.nudged == 0 { task.updated } else { task.nudged };
        let reminder = reminder_at(&task.status, since, now).filter(|_| !overdue);
        if !overdue && !stalled && reminder.is_none() {
            continue;
        }
        let hours = now.saturating_sub(task.last_activity) / 3_600_000;
        let (headline, message) = if overdue {
            ("任务已到期", format!("【任务到期 · {}】这个任务的截止时间已到，状态还是「{}」。请看看进展，能推进就推进；推进不了就告诉用户原因和新的预计时间{USER_REPLY_TASK_HINT}。", task.title, status_label(&task.status)))
        } else if reminder.is_some() {
            let drift = if remote_node(hub, task.payload["session_node_id"].as_str()).is_none() {
                crate::messaging::worktrees::task_checkout(hub, &task.id)
                    .or_else(|| {
                        let dto = ctx.as_ref()?.runtimes.snapshot(task.session_id?)?;
                        Some(std::path::PathBuf::from(dto["cwd"].as_str()?))
                    })
                    .and_then(|cwd| crate::messaging::worktrees::main_drift(&cwd))
                    .unwrap_or_default()
            } else {
                String::new()
            };
            ("任务需要确认", format!("【待确认 · {}】{}{}{USER_REPLY_TASK_HINT}", task.title, task.reason, drift))
        } else {
            ("任务卡住", format!("【任务卡住 · {}】执行它的会话已经 {hours} 小时没有动静。请用 kode_sessions_send 问问进展或换个办法推进；需要用户的话标为 needs_user 并告诉用户{USER_REPLY_TASK_HINT}。", task.title))
        };
        let next = reminder.unwrap_or(now);
        match store.claim_reminder(&task, next) {
            Ok(true) => task.nudged = next,
            Ok(false) => continue,
            Err(error) => {
                tracing::warn!(%error, task_id = %task.id, "could not persist reminder");
                continue;
            }
        }
        // Replaying a tick after a crash must not mint a new key: `nudged`
        // is the durable watermark that gates these reminders.
        let key = if overdue { format!("task.{}.due.{}", task.id, task.due.unwrap_or(now)) }
            else if reminder.is_some() { format!("task.{}.needs_user_remind.{}", task.id, task.nudged) }
            else { format!("task.{}.stall.{}", task.id, task.nudged) };
        attention::post_to_main(hub, &task.bot, message, key.clone(), None);
        attention::notify(hub, &task.bot, &key, headline, &task.title, "warning", task.session_id, Some(&task.title));
        hub.ext.watches.changed(hub);
    }
}

pub(crate) fn view(hub: &Hub, bot: Option<&str>) -> anyhow::Result<Vec<TaskRecord>> {
    hub.ext.store.tasks(bot, crate::now_ms().saturating_sub(RECENT_CLOSED_MS))
}

#[derive(Deserialize)]
pub(super) struct ListQuery {
    bot: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NotifyMainInput {
    owner_partner_id: String,
    text: String,
    #[serde(default)]
    key: Option<String>,
    #[serde(default)]
    task_id: Option<String>,
    #[serde(default)]
    partner_task_id: Option<String>,
}

pub(super) async fn list(State(hub): State<Arc<Hub>>, h: HeaderMap, Query(q): Query<ListQuery>) -> Result<Json<Value>> {
    super::admin(&hub, &h)?;
    if let Some(bot) = q.bot.as_deref() {
        crate::messaging::bots::require_explicit_id(bot)?;
    }
    let tasks: Vec<_> = view(&hub, q.bot.as_deref())?.into_iter().map(tool_task).collect();
    Ok(Json(json!({"tasks": tasks})))
}

pub(crate) fn apply_change(hub: &Hub, change: Change) -> Result<Value> {
    let task = match change {
        Change::Upsert { mut task } => {
            if let Some(id) = task.id.as_deref() {
                task.id = Some(resolve_id(hub, id, task.bot.as_deref())?);
            }
            task.user_initiated = true;
            // Only this owner endpoint may attribute an edit to the human.
            let before = task.id.as_deref().map(|id| hub.ext.store.task(id)).transpose()?.flatten();
            let note = task.note.clone().unwrap_or_default();
            let saved = upsert(hub, task)?;
            if let Some(old) = before.filter(|old| old.status == "needs_user") {
                let action = match saved.status.as_str() {
                    "cancelled" => "cancel",
                    "needs_user" if note.trim().is_empty() && old.reason == saved.reason && old.detail == saved.detail => "",
                    "needs_user" => "note",
                    "in_progress" => "resume",
                    _ => "",
                };
                if !action.is_empty() {
                    super::pa_decision_journal::record(hub, &old, "task_needs_user_resolved", action, &note);
                }
            }
            saved
        },
        Change::Approve { id, note } => approve(hub, &resolve_id(hub, &id, None)?, &note, true)?,
        Change::Reject { id, note } => approve(hub, &resolve_id(hub, &id, None)?, &note, false)?,
        Change::ApproveOnce { id } => super::proposals::review(hub, &id, super::proposals::Review::Approve)?,
        Change::DraftWorktree { id } => super::proposals::review(hub, &id, super::proposals::Review::Draft)?,
        Change::TrustCategoryL3 { id } => super::proposals::review(hub, &id, super::proposals::Review::Trust)?,
        Change::IgnoreDemote { id } => super::proposals::review(hub, &id, super::proposals::Review::Ignore)?,
        Change::Delete { id } => {
            let id = resolve_id(hub, &id, None)?;
            if hub.ext.store.task(&id)?.is_some_and(|task| task.kind == "proposal") {
                return Err(bad("Proposals are retained for cooldown and review accounting"));
            }
            if !hub.ext.store.delete_task(&id)? {
                return Err(Error(StatusCode::NOT_FOUND, "这个任务已不存在".into()));
            }
            hub.ext.watches.changed(hub);
            return Ok(json!({"deleted": id}));
        }
    };
    Ok(json!({"task": tool_task(task)}))
}

pub(super) async fn change(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(change): Json<Change>) -> Result<Json<Value>> {
    super::admin(&hub, &h)?;
    let worker = hub.clone();
    let applied = tokio::task::spawn_blocking(move || apply_change(&worker, change))
        .await.map_err(|err| bad(err.to_string()))??;
    // A closed task finishes its bound session right away; the same plan,
    // cascade and release effects as the background pass handle the rest.
    if matches!(applied["task"]["status"].as_str(), Some("done" | "cancelled")) {
        crate::messaging::session_lifecycle::settle_after_completion(&hub).await;
        super::evaluate_pa_revisions(&hub);
    }
    Ok(Json(applied))
}

pub(super) async fn notify_main(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(input): Json<NotifyMainInput>,
) -> Result<Json<Value>> {
    super::admin(&hub, &h)?;
    let owner = input.owner_partner_id.trim();
    if owner.is_empty() {
        return Err(bad("owner_partner_id is required"));
    }
    crate::messaging::bots::require_explicit_id(owner).map_err(|error| bad(error.to_string()))?;
    let text = input.text.trim();
    if text.is_empty() {
        return Err(bad("text is required"));
    }
    if text.len() > MAX_CONTENT_BYTES {
        return Err(bad(format!("text exceeds {MAX_CONTENT_BYTES} bytes")));
    }
    let task_hint = input.task_id.as_deref().or(input.partner_task_id.as_deref()).map(str::trim).filter(|value| !value.is_empty());
    // Full hints may identify external work items. A board short ID must
    // resolve locally so retries with either representation share a key.
    let canonical_hint = task_hint.filter(|hint| is_short_id(hint))
        .map(|hint| resolve_owned_id(&hub, hint, Some(owner))).transpose()?;
    let task_hint = canonical_hint.as_deref().or(task_hint);
    let key = match input.key.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) if valid_id(value) => value.to_owned(),
        Some(_) => return Err(bad("key must be 1-160 ASCII letters, digits, '.', '_', ':', or '-'")),
        None => task_hint
            .map(|hint| format!("notify-main.{hint}"))
            .filter(|key| valid_id(key))
            .unwrap_or_else(|| format!("notify-main-{}", uuid::Uuid::new_v4().simple())),
    };
    let (_, roster) = crate::messaging::bots::roster(&hub).map_err(|error| bad(error.to_string()))?;
    let Some(bot) = roster.bots.iter().find(|bot| bot.id == owner) else {
        return Err(Error(StatusCode::NOT_FOUND, format!("unknown owner_partner_id: {owner}")));
    };
    if bot.main_session.is_none() {
        return Err(Error(StatusCode::CONFLICT, format!("partner {owner} has no main conversation")));
    }
    if !attention::post_to_main(&hub, owner, text.to_owned(), key, None) {
        return Err(Error(StatusCode::SERVICE_UNAVAILABLE, format!("partner {owner} main conversation is unavailable")));
    }
    tracing::debug!(
        owner_partner_id = owner,
        task_id = input.task_id.as_deref().unwrap_or_default(),
        partner_task_id = input.partner_task_id.as_deref().unwrap_or_default(),
        "notified partner main conversation"
    );
    Ok(Json(json!({
        "ok": true,
        "owner_partner_id": owner,
        "delivery": "accepted",
    })))
}

pub(in crate::messaging) fn remote_digest_source(hub: &Hub, task: &str) -> Option<(String, String)> {
    let task = hub.ext.store.task(task).ok().flatten()?;
    if task.kind != BotTaskKind::Task.as_str() {
        return None;
    }
    let node = task.payload["session_node_id"].as_str()?;
    if hub.is_local_node(Some(node)) {
        return None;
    }
    Some((node.to_owned(), task.session_uuid?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn crockford_short_id_uses_the_first_fifty_hash_bits() {
        let id = "task-0123456789abcdef0123456789abcdef";
        let code = short_id(id);
        assert_eq!(code, "QW233YTPZ7");
        assert_eq!(normalize_short_id(" oIl-ab cdEFg ").as_deref(), Some("011ABCDEFG"));
        assert_eq!(normalize_short_id(&code.to_ascii_lowercase()).as_deref(), Some(code.as_str()));
        assert_eq!(normalize_short_id("011ABCDEFU"), None);
        assert_eq!(normalize_short_id("011ABCDEFＧ"), None);
        assert_eq!(normalize_short_id(id), None);
    }

    #[tokio::test]
    async fn short_id_collision_includes_closed_and_other_boards() {
        let root = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "short-id-test".into());
        let hub = Hub::open_with_agent_home(
            crate::messaging::Config {
                node_id: "short-id-test".into(),
                database: root.path().join("messages.sqlite"),
                peers: vec![],
            },
            &ctx,
            root.path().join("agent-home"),
        ).unwrap();
        let id = "task-0123456789abcdef0123456789abcdef";
        let other = "task-fedcba9876543210fedcba9876543210";
        for (id, bot, closed) in [(id, "mine", None), (other, "theirs", Some(1))] {
            hub.ext.store.save_task(&TaskRecord {
                id: id.into(), bot: bot.into(), kind: "task".into(),
                title: "Find the task".into(), status: "planned".into(),
                detail: String::new(), reason: String::new(), payload: json!({}),
                session_id: None, session_uuid: None, due: None, nudged: 0,
                last_activity: 0, created: 0, updated: 0, closed,
            }).unwrap();
        }
        let derive = |_: &str| "011ABCDEFG".to_owned();
        let error = resolve_id_with(&hub, "oIl-ab cdefg", None, derive).err().unwrap();
        assert_eq!(error.0, StatusCode::CONFLICT);
        assert!(error.1.contains(id) && error.1.contains(other));
        let error = resolve_id_with(&hub, "011ABCDEFG", Some("mine"), derive).err().unwrap();
        assert_eq!(error.0, StatusCode::CONFLICT);
        assert!(error.1.contains(id) && !error.1.contains(other));
        assert_eq!(resolve_id_with(&hub, other, None, derive).ok().as_deref(), Some(other));
        assert_eq!(resolve_id(&hub, &short_id(other), None).ok().as_deref(), Some(other));
        let error = resolve_id_with(&hub, "011ABCDEFH", Some("mine"), derive).err().unwrap();
        assert_eq!(error.0, StatusCode::NOT_FOUND);
        assert!(error.1.contains("011ABCDEFG (Find the task)"));
    }

    #[test]
    fn needs_user_reminders_use_stable_daily_boundaries() {
        let day = NEEDS_USER_REMIND_MS;
        assert_eq!(reminder_at("waiting", 10, day + 10), None);
        assert_eq!(reminder_at("needs_user", 10, day + 9), None);
        let first = reminder_at("needs_user", 10, day + 15).unwrap();
        assert_eq!(first, day + 10);
        assert_eq!(reminder_at("needs_user", first, day + 15), None);
        assert_eq!(reminder_at("needs_user", first, first + day), Some(first + day));
        assert_eq!(reminder_at("needs_user", 10, 3 * day + 12), Some(3 * day + 10));
    }

    #[test]
    fn dependency_validation_rejects_cycles_and_self_edges() {
        let mut graph = BTreeMap::new();
        graph.insert("task-a".to_string(), vec!["task-b".to_string()]);
        graph.insert("task-b".to_string(), vec![]);
        graph.insert("task-c".to_string(), vec![]);
        assert!(validate_dependencies(&graph, "task-c", &["task-a".into()]).is_ok());
        assert!(validate_dependencies(&graph, "task-a", &["task-c".into()]).is_ok());
        assert!(validate_dependencies(&graph, "task-a", &["task-a".into()]).is_err());
        // task-c -> task-a -> task-b -> task-c closes the cycle.
        graph.insert("task-b".to_string(), vec!["task-c".to_string()]);
        assert!(validate_dependencies(&graph, "task-c", &["task-a".into()]).is_err());
        assert!(validate_dependencies(&graph, "task-c", &vec!["x".into(); 33]).is_err());
    }

    #[test]
    fn trace_identity_is_stable_and_inherited() {
        let mut task = TaskRecord {
            id: "task-x".into(),
            bot: "kit".into(),
            kind: "task".into(),
            title: "t".into(),
            detail: String::new(),
            status: "planned".into(),
            reason: String::new(),
            payload: json!({}),
            session_id: None,
            session_uuid: None,
            due: None,
            nudged: 0,
            last_activity: 0,
            created: 0,
            updated: 0,
            closed: None,
        };
        ensure_trace(&mut task, Some("trace-parent"), Some("task-parent"));
        assert_eq!(trace_id_for(&task).as_deref(), Some("trace-parent"));
        assert_eq!(task.payload["parent_task_id"], "task-parent");
        let before = trace_id_for(&task);
        ensure_trace(&mut task, None, None);
        assert_eq!(trace_id_for(&task), before);
        task.payload = json!({});
        ensure_trace(&mut task, None, None);
        assert!(trace_id_for(&task).unwrap().starts_with("trace-"));
    }
}


fn sync_running_tool(hub: &Hub, task: &mut TaskRecord, dto: &Value, now: u64) {
    let running = &dto["running_tool"];
    let previous = &task.payload["runtime_status"];
    let asked = dto["asked"].as_u64().or(previous["asked"].as_u64()).unwrap_or(0);
    let limit = std::env::var("KODE_TOOL_STALL_SECS").ok().and_then(|value| value.parse::<u64>().ok())
        .filter(|limit| *limit > 0).unwrap_or(1800);
    let stalled = asked == 0 && running["last_progress_ms"].as_u64().or(running["started_at_ms"].as_u64())
        .is_some_and(|progress| now.saturating_sub(progress) / 1000 >= limit);
    let runtime = json!({"status":dto["status"], "asked":asked, "asked_summary":previous["asked_summary"],
        "running_tool":running, "tool_stalled":stalled});
    if *previous != runtime {
        task.payload["runtime_status"] = runtime;
        if let Err(error) = hub.ext.store.save_task_runtime_status(&task.id, task.session_id.unwrap_or_default(), &task.payload["runtime_status"]) {
            tracing::warn!(%error, task_id=%task.id, "could not update task runtime status");
            return;
        }
    }
    if !stalled {
        return;
    }
    let key = format!("task.{}.tool-stalled.{}.{}", task.id, running["call_id"], running["started_at_ms"]);
    if hub.ext.store.state(&key).ok().flatten().is_some() || hub.ext.store.set_state(&key, &json!(true)).is_err() {
        return;
    }
    attention::notify(hub, &task.bot, &key, "工具运行超时", running["summary"].as_str().unwrap_or_default(),
        "warning", task.session_id, Some(&task.title));
    super::publish_pa_event(hub, "pa.notification", json!({
        "reason":"tool_stalled", "task_id":task.id, "title":task.title, "runtime_status":task.payload["runtime_status"],
    }));
}
