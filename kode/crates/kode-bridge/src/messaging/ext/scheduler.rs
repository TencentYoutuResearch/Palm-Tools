//! Declarative dispatch: score online nodes against `DispatchConstraints`,
//! validate task DAGs, create an idempotent session on the winner, and claim
//! queued/blocked work from the 60 s watch tick.
//!
//! All selection logic is pure ([`select_node`], [`validate_dependencies`],
//! [`dependency_gate`]); the async half only gathers node facts, calls the
//! shared `node_directory` proxy and patches task payloads through
//! `tasks::upsert`, which is the single source of board change notifications.
use super::{attention, store::{self, TaskRecord}, tasks};
use crate::messaging::Hub;
use futures_util::future::join_all;
use kode_protocol::{BackendCapabilities, DispatchConstraints, TaskDispatchState};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::{BTreeMap, BTreeSet}, future::Future, sync::Arc, time::Duration};

/// One node's facts as seen by the scheduler. Built from the shared directory
/// plus inventory/workspaces/backends probes; a failed probe degrades to
/// "unknown", never to an optimistic guess.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub(super) struct NodeCandidate {
    pub(super) node_id: String,
    pub(super) transport: String,
    pub(super) online: bool,
    pub(super) os: String,
    pub(super) arch: String,
    pub(super) load_1m: Option<f64>,
    pub(super) adb: bool,
    pub(super) workspaces: Vec<String>,
    pub(super) backends: Vec<String>,
    pub(super) capabilities: BTreeMap<String, BackendCapabilities>,
    pub(super) quota_pressure: f64,
    pub(super) active_tasks: usize,
}

/// Why a node won. Serialized verbatim into `payload["dispatch"]["decision"]`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub(super) struct Decision {
    pub(super) node_id: String,
    pub(super) transport: String,
    pub(super) score: i64,
    pub(super) reasons: Vec<String>,
}

/// A node is full at this many in-flight dispatched tasks.
const MAX_ACTIVE_TASKS: usize = 4;
/// Local inventory probes (`adb` 4 s, per-agent 2 s) need headroom.
const PROBE_TIMEOUT: Duration = Duration::from_secs(6);
const RETRY_MS: u64 = 60_000;
const MAX_RETRY_MS: u64 = 10 * 60_000;
const MAX_ATTEMPTS: u64 = 12;
const MAX_WORKSPACES: usize = 64;

/// Hard constraint rejection reason, or `None` when the candidate is viable.
fn hard_reject(c: &NodeCandidate, constraints: &DispatchConstraints) -> Option<String> {
    if !c.online {
        return Some("节点不在线".into());
    }
    if let Some(os) = constraints.os.as_deref().filter(|s| !s.is_empty()) {
        if c.os.is_empty() || !c.os.eq_ignore_ascii_case(os) {
            return Some(format!("系统不匹配（需要 {os}，节点 {}", if c.os.is_empty() { "未知" } else { &c.os }));
        }
    }
    if let Some(arch) = constraints.arch.as_deref().filter(|s| !s.is_empty()) {
        if c.arch.is_empty() || !c.arch.eq_ignore_ascii_case(arch) {
            return Some(format!("架构不匹配（需要 {arch}，节点 {}）", if c.arch.is_empty() { "未知" } else { &c.arch }));
        }
    }
    if let Some(backend) = constraints.backend.as_deref().filter(|s| !s.is_empty()) {
        let known = c.backends.iter().any(|b| b.eq_ignore_ascii_case(backend))
            || c.capabilities.keys().any(|b| b.eq_ignore_ascii_case(backend));
        if !known {
            return Some(format!("节点没有 Backend {backend}"));
        }
    }
    if constraints.requires_adb == Some(true) && !c.adb {
        return Some("节点没有 ADB".into());
    }
    if let Some(workspace) = constraints.workspace.as_deref().filter(|s| !s.is_empty()) {
        if !c.workspaces.iter().any(|w| workspace_eq(w, workspace)) {
            return Some(format!("节点没有工作区 {workspace}"));
        }
    }
    if let Some(max) = constraints.max_load_1m {
        match c.load_1m {
            Some(load) if load.is_finite() && load <= max => {}
            Some(load) => return Some(format!("负载 {load:.2} 超过上限 {max:.2}")),
            None => return Some("节点负载未知，无法满足 max_load_1m".into()),
        }
    }
    if c.active_tasks >= MAX_ACTIVE_TASKS {
        return Some(format!("节点并发满载（{}/{}）", c.active_tasks, MAX_ACTIVE_TASKS));
    }
    if c.quota_pressure >= 1.0 {
        return Some("节点配额已用尽".into());
    }
    None
}

fn basename(path: &str) -> &str {
    path.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or("")
}

fn workspace_eq(have: &str, want: &str) -> bool {
    have.eq_ignore_ascii_case(want)
        || basename(have).eq_ignore_ascii_case(want)
        || basename(want).eq_ignore_ascii_case(have)
}

/// All rejects for a candidate set; used as the queue's human-readable reason.
pub(super) fn rejection_reasons(candidates: &[NodeCandidate], constraints: &DispatchConstraints) -> Vec<String> {
    if candidates.is_empty() {
        return vec!["没有在线节点".into()];
    }
    candidates
        .iter()
        .filter_map(|c| hard_reject(c, constraints).map(|r| format!("{}：{r}", c.node_id)))
        .collect()
}

/// Pick the best viable node. Hard constraints exclude; the rest is a bounded,
/// deterministic score (preferred node, load, quota pressure, active tasks).
pub(super) fn select_node(candidates: &[NodeCandidate], constraints: &DispatchConstraints) -> Option<Decision> {
    let mut scored: Vec<(i64, String, NodeCandidate, Vec<String>)> = vec![];
    for c in candidates {
        if let Some(reason) = hard_reject(c, constraints) {
            tracing::debug!(node = %c.node_id, %reason, "dispatch candidate rejected");
            continue;
        }
        let mut reasons = vec!["节点在线且满足全部硬约束".to_owned()];
        let mut score = 1000i64;
        if let Some(preferred) = constraints.preferred_node.as_deref().filter(|s| !s.is_empty()) {
            if c.node_id.eq_ignore_ascii_case(preferred) || c.transport.eq_ignore_ascii_case(preferred) {
                score += 500;
                reasons.push(format!("命中 preferred_node {preferred}"));
            }
        }
        if let Some(backend) = constraints.backend.as_deref().filter(|s| !s.is_empty()) {
            if let Some(caps) = c.capabilities.get(backend) {
                let bits = BackendCapabilities::FIELDS.iter().filter(|f| caps.get(f)).count();
                score += bits as i64 * 5;
                reasons.push(format!("Backend {backend} 有 {bits} 项能力"));
            }
        }
        if let Some(load) = c.load_1m.filter(|l| l.is_finite() && *l >= 0.0) {
            let penalty = (load.min(50.0) * 20.0).round() as i64;
            score -= penalty;
            reasons.push(format!("负载 {load:.2} 扣 {penalty} 分"));
        } else {
            reasons.push("负载未知，不额外扣分".into());
        }
        let quota = (c.quota_pressure.clamp(0.0, 1.0) * 300.0).round() as i64;
        score -= quota;
        reasons.push(format!("配额压力 {:.2} 扣 {quota} 分", c.quota_pressure.clamp(0.0, 1.0)));
        let busy = c.active_tasks as i64 * 60;
        score -= busy;
        reasons.push(format!("活跃任务 {} 个扣 {busy} 分", c.active_tasks));
        if c.transport == "local" {
            score += 30;
            reasons.push("本机传输少一跳".into());
        }
        reasons.push(format!("最终得分 {score}"));
        scored.push((score, c.node_id.clone(), c.clone(), reasons));
    }
    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let (score, _, node, reasons) = scored.into_iter().next()?;
    Some(Decision { node_id: node.node_id, transport: node.transport, score, reasons })
}

/// DAG sanity: every prerequisite exists, nothing depends on itself, no cycle.
pub(super) fn validate_dependencies(graph: &BTreeMap<String, Vec<String>>) -> Result<(), String> {
    for (id, deps) in graph {
        if deps.iter().any(|d| d == id) {
            return Err(format!("任务 {id} 不能依赖自己"));
        }
        for dep in deps {
            if !graph.contains_key(dep) {
                return Err(format!("任务 {id} 的前置 {dep} 不存在"));
            }
        }
    }
    let mut done = BTreeSet::new();
    let mut stack = vec![];
    for start in graph.keys() {
        if done.contains(start) {
            continue;
        }
        stack.clear();
        stack.push((start.clone(), 0usize));
        while let Some((id, index)) = stack.pop() {
            let deps = &graph[&id];
            if index == 0 {
                // `stack` itself is the active path; an id already there is a cycle.
                if stack.iter().any(|(p, _)| p == &id) {
                    return Err(format!("依赖存在环：{id}"));
                }
            }
            if let Some(dep) = deps.get(index) {
                if done.contains(dep) {
                    stack.push((id.clone(), index + 1));
                    continue;
                }
                if stack.iter().any(|(p, _)| p == dep) || dep == &id {
                    return Err(format!("依赖存在环：{dep}"));
                }
                stack.push((id.clone(), index + 1));
                stack.push((dep.clone(), 0));
            } else {
                done.insert(id);
            }
        }
    }
    Ok(())
}

/// `None` means the gate is open; otherwise the Chinese blocking reason.
/// A cancelled prerequisite wins over a merely unfinished one.
pub(super) fn dependency_gate(depends_on: &[String], statuses: &BTreeMap<String, String>) -> Option<String> {
    let cancelled: Vec<&str> = depends_on
        .iter()
        .filter(|id| statuses.get(*id).map(String::as_str) == Some("cancelled"))
        .map(String::as_str)
        .collect();
    if !cancelled.is_empty() {
        return Some(format!("前置任务已取消：{}", cancelled.join("、")));
    }
    let pending: Vec<&str> = depends_on
        .iter()
        .filter(|id| statuses.get(*id).map(String::as_str) != Some("done"))
        .map(String::as_str)
        .collect();
    if !pending.is_empty() {
        return Some(format!("等待前置任务完成：{}", pending.join("、")));
    }
    None
}

fn number(v: &Value) -> Option<f64> {
    v.as_f64().or_else(|| v.as_str()?.parse::<f64>().ok())
}

fn collect_workspaces(v: &Value) -> Vec<String> {
    let rows = v["workspaces"].as_array().or_else(|| v["paths"].as_array()).or_else(|| v.as_array());
    let mut out: Vec<String> = vec![];
    for row in rows.into_iter().flatten() {
        let mut add = |s: &str| {
            let s = s.trim();
            if !s.is_empty() && out.len() < MAX_WORKSPACES && !out.iter().any(|w| w == s) {
                out.push(s.to_owned());
            }
        };
        if let Some(s) = row.as_str() {
            add(s);
        } else {
            for key in ["path", "cwd", "name", "title", "id", "display_name", "workspace"] {
                if let Some(s) = row[key].as_str() {
                    add(s);
                }
            }
        }
    }
    out
}

fn collect_backends(v: &Value) -> (Vec<String>, BTreeMap<String, BackendCapabilities>) {
    let mut names: Vec<String> = vec![];
    let mut caps = BTreeMap::new();
    let mut add = |key: &str, raw: Option<&Value>| {
        let key = key.trim();
        if key.is_empty() || names.iter().any(|n| n.eq_ignore_ascii_case(key)) {
            return;
        }
        names.push(key.to_owned());
        let value = raw.cloned().unwrap_or_default();
        caps.insert(key.to_owned(), serde_json::from_value(value).unwrap_or_default());
    };
    if let Some(rows) = v["backends"].as_array().or_else(|| v["agents"].as_array()).or_else(|| v.as_array()) {
        for row in rows {
            let key = row.as_str().unwrap_or_else(|| {
                ["key", "backend_key", "name", "id"].iter().find_map(|k| row[*k].as_str()).unwrap_or("")
            });
            let raw = row["capabilities"].as_object().map(|_| &row["capabilities"])
                .or_else(|| v["capabilities"].get(key));
            add(key, raw);
        }
    }
    if let Some(map) = v["capabilities"].as_object() {
        for (key, value) in map {
            if value.is_object() {
                add(key, Some(value));
            }
        }
    }
    if let Some(map) = v["backends"].as_object() {
        for (key, value) in map {
            if value.is_object() {
                add(key, Some(&value["capabilities"]));
            }
        }
    }
    (names, caps)
}

/// A probe that fails or times out degrades to `Null` (unknown facts).
async fn probe<F>(fut: F) -> Value
where
    F: Future<Output = Result<(crate::node_directory::NodeInfo, Value), String>>,
{
    match tokio::time::timeout(PROBE_TIMEOUT, fut).await {
        Ok(Ok((_, value))) => value,
        Ok(Err(error)) => {
            tracing::debug!(%error, "node dispatch probe failed");
            Value::Null
        }
        Err(_) => {
            tracing::debug!("node dispatch probe timed out");
            Value::Null
        }
    }
}

/// Quota pressure from a worker inventory. Older workers only had scalar
/// fields; the additive `quota` object carries the normalized pressure and
/// per-backend 429 state written by `worker_inventory::collect`.
fn quota_pressure(inventory: &Value) -> f64 {
    [
        &inventory["quota"]["pressure"],
        &inventory["quota_pressure"],
        &inventory["quota_usage"],
    ]
    .iter()
    .find_map(|v| number(v))
    .unwrap_or_else(|| {
        // A scalar-less snapshot still saturates when any backend is 429.
        let rows = inventory["quota"]["backends"]
            .as_array()
            .or_else(|| inventory["quota_usage"].as_array());
        rows.filter(|rows| rows.iter().any(|row| row["rateLimited"] == true))
            .map(|_| 1.0)
            .unwrap_or(0.0)
    })
    .clamp(0.0, 1.0)
}

fn active_task_counts(tasks: &[TaskRecord]) -> BTreeMap<String, usize> {
    let mut counts = BTreeMap::new();
    for task in tasks {
        if !matches!(task.status.as_str(), "in_progress" | "waiting") {
            continue;
        }
        let node = task.payload["session_node_id"]
            .as_str()
            .or_else(|| task.payload["dispatch"]["node_id"].as_str())
            .unwrap_or_default();
        if !node.is_empty() {
            *counts.entry(node.to_owned()).or_default() += 1;
        }
    }
    counts
}

fn backend_pressure(inventory: &Value, backend: Option<&str>) -> f64 {
    if let Some(key) = backend.filter(|s| !s.is_empty()) {
        if let Some(rows) = inventory["quota"]["backends"].as_array().or_else(|| inventory["quota_usage"].as_array()).filter(|rows| !rows.is_empty()) {
            return rows.iter().filter(|row| row["backend"].as_str().is_some_and(|b| b.eq_ignore_ascii_case(key)))
                .map(|row| if row["rateLimited"] == true || row["status"] == "rate_limited" { 1.0 } else { row["pressure"].as_f64().unwrap_or_default() }).fold(0.0, f64::max);
        }
    }
    quota_pressure(inventory)
}

async fn gather_candidates(hub: &Arc<Hub>, ctx: &Arc<crate::Ctx>, backend: Option<&str>) -> Vec<NodeCandidate> {
    let nodes = crate::node_directory::list_public_nodes(ctx, Some(hub)).await;
    let counts = active_task_counts(&super::tasks::view(hub, None).unwrap_or_default());
    let futures = nodes.into_iter().filter(|n| n.online).map(|node| {
        let ctx = Arc::clone(ctx);
        let hub = Arc::clone(hub);
        let active = *counts.get(&node.node_id).unwrap_or(&0);
        async move {
            let (inventory, workspaces, backends) = tokio::join!(
                probe(crate::node_directory::get_node_inventory(&ctx, Some(&hub), &node.node_id)),
                probe(crate::node_directory::list_node_workspaces(&ctx, Some(&hub), &node.node_id)),
                probe(crate::node_directory::list_node_backends(&ctx, Some(&hub), &node.node_id)),
            );
            let (backends, capabilities) = collect_backends(&backends);
            let quota_pressure = backend_pressure(&inventory, backend);
            NodeCandidate {
                node_id: node.node_id.clone(),
                transport: node.preferred_transport.clone(),
                online: node.online,
                os: inventory["worker"]["os"].as_str().unwrap_or_default().to_owned(),
                arch: inventory["worker"]["arch"].as_str().unwrap_or_default().to_owned(),
                load_1m: number(&inventory["resources"]["load_1m"]),
                adb: inventory["adb"]["available"] == true
                    || inventory["capabilities"].as_array().is_some_and(|a| a.iter().any(|c| c == "adb")),
                workspaces: collect_workspaces(&workspaces),
                backends,
                capabilities,
                quota_pressure,
                active_tasks: active,
            }
        }
    });
    join_all(futures).await
}

fn idempotency_key(request: &Value, task_id: Option<&str>, trace_id: &str) -> String {
    if let Some(key) = request["idempotency_key"].as_str().filter(|k| crate::messaging::model::valid_id(k)) {
        return key.to_owned();
    }
    format!("dispatch-{}", &store::digest(task_id.unwrap_or(trace_id))[..24])
}

/// Translate the declarative request into the session-create body of the
/// shared node proxy. Unknown keys are kept (additive wire contract).
fn create_body(
    request: &Value,
    constraints: &DispatchConstraints,
    candidate: Option<&NodeCandidate>,
    task_id: Option<&str>,
    trace_id: &str,
) -> Value {
    let mut body = request.clone();
    if !body.is_object() {
        body = json!({});
    }
    let text = |keys: &[&str]| -> Option<String> {
        keys.iter().find_map(|k| request[*k].as_str()).map(str::to_owned).filter(|s| !s.trim().is_empty())
    };
    if body["backend_key"].is_null() {
        if let Some(backend) = text(&["backend_key", "backend", "agent"]).or_else(|| constraints.backend.clone()) {
            body["backend_key"] = json!(backend);
        }
    }
    if body["prompt"].is_null() {
        if let Some(prompt) = text(&["prompt", "task", "text"]) {
            body["prompt"] = json!(prompt);
        }
    }
    if body["title"].is_null() {
        body["title"] = json!(text(&["title"]).unwrap_or_else(|| "Unified Dispatch".into()));
    }
    if body["cwd"].is_null() {
        let wanted = constraints.workspace.as_deref().or_else(|| request["workspace"].as_str()).unwrap_or_default();
        let cwd = candidate
            .map(|c| c.workspaces.as_slice())
            .unwrap_or_default()
            .iter()
            .find(|w| crate::messaging::model::portable_absolute(w) && workspace_eq(w, wanted))
            .cloned()
            .or_else(|| text(&["cwd"]).filter(|p| crate::messaging::model::portable_absolute(p)))
            .or_else(|| (!wanted.is_empty() && crate::messaging::model::portable_absolute(wanted)).then(|| wanted.to_owned()));
        if let Some(cwd) = cwd {
            body["cwd"] = json!(cwd);
        }
    }
    body["idempotency_key"] = json!(idempotency_key(request, task_id, trace_id));
    body["trace_id"] = json!(trace_id);
    body
}

/// Score the current directory, then create the session on the winner.
/// Without a viable node, `queue_if_offline` returns the queued envelope for
/// the caller to store in `payload["dispatch"]`.
pub(super) async fn dispatch(
    hub: &Arc<Hub>,
    task_id: Option<&str>,
    constraints: &DispatchConstraints,
    request: &Value,
    queue_if_offline: bool,
) -> Result<Value, String> {
    let ctx = hub.ctx.upgrade().ok_or_else(|| "backend stopping".to_owned())?;
    let candidates = gather_candidates(hub, &ctx, constraints.backend.as_deref().or(request["backend_key"].as_str())).await;
    let trace_id = request["trace_id"].as_str().filter(|s| !s.is_empty()).map(str::to_owned)
        .unwrap_or_else(|| format!("trace-{}", task_id.unwrap_or("dispatch")));
    let Some(decision) = select_node(&candidates, constraints) else {
        let reason = rejection_reasons(&candidates, constraints).join("；");
        if !queue_if_offline {
            return Err(reason);
        }
        return Ok(json!({
            "state": TaskDispatchState::Queued.as_str(),
            "reason": reason,
            "attempts": 1,
            "next_retry_at": crate::now_ms().saturating_add(RETRY_MS),
            "constraints": serde_json::to_value(constraints).unwrap_or_else(|_| json!({})),
            "request": request.clone(),
            "decision": {"reasons": rejection_reasons(&candidates, constraints)},
            "trace_id": trace_id,
        }));
    };
    // Tool callers describe intent (`title`/`task`/`backend`/`workspace`);
    // `/api/v1/sessions` expects `backend_key`/`prompt`/`cwd`. Normalize both
    // shapes here so a queued request and an immediate one create the same
    // session, and resolve a workspace name to the winner's absolute cwd.
    let body = create_body(request, constraints, candidates.iter().find(|c| c.node_id == decision.node_id), task_id, &trace_id);
    let (node, session) = crate::node_directory::create_remote_session(&ctx, Some(hub), &decision.node_id, body).await?;
    Ok(json!({
        "state": TaskDispatchState::Dispatched.as_str(),
        "node_id": node.node_id,
        "transport": node.preferred_transport,
        "session": session,
        "decision": decision,
        "trace_id": trace_id,
    }))
}

/// Resume the same operation after cancellation, process restart, or a lost
/// response. Once chosen, the node and the normalized create body are pinned.
pub(super) async fn run_intent(hub: &Arc<Hub>, id: &str, notify: bool) -> Result<Value, String> {
    static LOCKS: [tokio::sync::Mutex<()>; 64] = [const { tokio::sync::Mutex::const_new(()) }; 64];
    let bucket = id.bytes().fold(0usize, |sum, byte| sum.wrapping_add(byte as usize)) % LOCKS.len();
    let _guard = LOCKS[bucket].lock().await;
    let read = || hub.ext.store.task(id).map_err(|error| error.to_string())?
        .ok_or_else(|| "Dispatch task no longer exists".to_owned());
    let mut task = read()?;
    let dispatch = &task.payload["dispatch"];
    if dispatch["receipt"].is_object() {
        let receipt = dispatch["receipt"].clone();
        if task.closed.is_none() && task.session_uuid.is_none() {
            apply_dispatched(hub, &task, &receipt, notify)?;
        }
        return Ok(receipt);
    }
    if task.closed.is_some() {
        return Ok(dispatch.clone());
    }
    if dispatch["state"] == TaskDispatchState::Blocked.as_str() {
        // Re-evaluate the persisted task against the current prerequisites.
        patch_dispatch(hub, &task, json!({}), None, None)?;
        task = read()?;
        if task.payload["dispatch"]["state"] == TaskDispatchState::Blocked.as_str() {
            return Ok(task.payload["dispatch"].clone());
        }
    }
    let dispatch = &task.payload["dispatch"];
    let ctx = hub.ctx.upgrade().ok_or_else(|| "backend stopping".to_owned())?;
    if task.session_id.is_some() || task.session_uuid.is_some() {
        return Err("Task is already linked to a session".into());
    }
    if dispatch["pinned"] != true {
        let constraints: DispatchConstraints = serde_json::from_value(dispatch["constraints"].clone())
            .map_err(|error| error.to_string())?;
        let owner = crate::messaging::bots::roster(hub).ok().and_then(|(_, r)| r.bots.into_iter().find(|b| b.id == task.bot));
        let candidates = gather_candidates(hub, &ctx, constraints.backend.as_deref().or_else(|| owner.as_ref().map(|b| b.backend_key.as_str()))).await;
        task = read()?;
        let intent = &task.payload["dispatch"];
        if task.closed.is_some() || intent["state"] == TaskDispatchState::Blocked.as_str() {
            return Ok(intent.clone());
        }
        if task.session_id.is_some() || task.session_uuid.is_some() {
            return Err("Task is already linked to a session".into());
        }
        let Some(decision) = select_node(&candidates, &constraints) else {
            let reason = rejection_reasons(&candidates, &constraints).join("；");
            let next_retry_at = crate::now_ms().saturating_add(RETRY_MS);
            patch_dispatch(hub, &task, json!({"reason": reason, "next_retry_at": next_retry_at}), None, None)?;
            if intent["queue_if_offline"] == false {
                return Err(reason);
            }
            return Ok(read()?.payload["dispatch"].clone());
        };
        let request = &intent["request"];
        let candidate = candidates.iter().find(|candidate| candidate.node_id == decision.node_id);
        let trace_id = request["trace_id"].as_str().unwrap_or_default();
        let mut body = create_body(request, &constraints, candidate, Some(id), trace_id);
        let fields = body.as_object_mut().expect("normalized create body is an object");
        fields.retain(|key, _| matches!(key.as_str(),
            "backend_key" | "cwd" | "title" | "prompt" | "permission_mode" | "idempotency_key" | "trace_id"
        ));
        fields.entry("backend_key").or_insert_with(|| json!(""));
        patch_dispatch(hub, &task, json!({
            "node_id": decision.node_id, "decision": decision, "pinned": true, "request": body,
        }), None, None)?;
        task = read()?;
    }
    let dispatch = &task.payload["dispatch"];
    let node = dispatch["node_id"].as_str().ok_or("Dispatch intent has no target node")?;
    let mut body = dispatch["request"].clone();
    body.as_object_mut().ok_or("Invalid pinned dispatch request")?.remove("trace_id");
    let key = body["idempotency_key"].clone();
    let result = crate::node_directory::create_remote_session(&ctx, Some(hub), node, body).await;
    let mut task = read()?;
    let (node, session) = match result {
        Ok((node, session)) if tasks::SessionRef::dispatched(hub, &json!({
            "node_id": node.node_id, "transport": node.preferred_transport, "session": session,
        })).is_some() => (node, session),
        other => {
            let error = match other {
                Err(error) => error,
                Ok(_) => "Creation receipt has no session identity".into(),
            };
            let attempts = task.payload["dispatch"]["attempts"].as_u64().unwrap_or(0) + 1;
            let next = retry_at(crate::now_ms(), attempts);
            patch_dispatch(hub, &task, json!({
                "attempts": attempts, "next_retry_at": next, "reason": error,
            }), None, None)?;
            return Ok(read()?.payload["dispatch"].clone());
        }
    };
    let receipt = json!({
        "state": TaskDispatchState::Dispatched.as_str(),
        "node_id": node.node_id,
        "transport": node.preferred_transport,
        "session": session,
        "decision": task.payload["dispatch"]["decision"],
        "trace_id": task.payload["dispatch"]["request"]["trace_id"],
        "idempotency_key": key,
    });
    patch_dispatch(hub, &task, json!({"receipt": receipt}), None, None)?;
    task = read()?;
    if task.closed.is_none() {
        apply_dispatched(hub, &task, &receipt, notify)?;
    }
    Ok(receipt)
}

fn string_list(v: &Value) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(|s| s.as_str().map(str::to_owned)).collect()
}

/// Merge a dispatch patch into a task's payload and persist it via `upsert`.
fn patch_dispatch(
    hub: &Hub,
    task: &TaskRecord,
    patch: Value,
    status: Option<&str>,
    reason: Option<&str>,
) -> Result<(), String> {
    let mut dispatch = task.payload["dispatch"].as_object().cloned().unwrap_or_default();
    for (key, value) in patch.as_object().cloned().unwrap_or_default() {
        dispatch.insert(key, value);
    }
    let input = tasks::Input { id: Some(task.id.clone()), status: status.map(str::to_owned), reason: reason.map(str::to_owned), dispatch: Some(Value::Object(dispatch)), ..Default::default() };
    tasks::upsert(hub, input).map(|_| ()).map_err(|e| e.1)
}

/// Claim a successful dispatch: bind the remote `SessionRef`, the dispatch
/// decision and the trace to the task, then wake the bot once.
pub(super) fn apply_dispatched(hub: &Hub, task: &TaskRecord, result: &Value, notify: bool) -> Result<(), String> {
    // The watcher and the direct return path can observe the same receipt.
    // Serialize and reload before invoking the shared binding path.
    static BIND_GATE: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
    let _guard = BIND_GATE.lock();
    let Some(task) = hub.ext.store.task(&task.id).map_err(|error| error.to_string())? else {
        return Ok(());
    };
    if task.payload["dispatch"]["intent"] == true
        && (task.session_uuid.is_some() || task.closed.is_some()
            || task.payload["dispatch"]["state"] == TaskDispatchState::Dispatched.as_str()
            || result["idempotency_key"] != task.payload["dispatch"]["request"]["idempotency_key"])
    {
        return Ok(());
    }
    let node_id = result["node_id"].as_str().unwrap_or_default().to_owned();
    let transport = result["transport"].as_str().filter(|t| crate::messaging::model::valid_id(t)).unwrap_or("headless");
    let session = tasks::SessionRef::dispatched(hub, result);
    let sid = session.as_ref().map(|session| session.session_id.clone()).unwrap_or_default();
    let mut dispatch = task.payload["dispatch"].clone();
    if !dispatch.is_object() {
        dispatch = json!({});
    }
    dispatch["state"] = json!(TaskDispatchState::Dispatched.as_str());
    dispatch["node_id"] = json!(node_id);
    dispatch["transport"] = json!(transport);
    dispatch["decision"] = result["decision"].clone();
    dispatch["trace_id"] = result["trace_id"].clone();
    let input = tasks::Input { id: Some(task.id.clone()), status: Some("in_progress".into()), reason: Some(String::new()), dispatch: Some(dispatch), session, ..Default::default() };
    tasks::upsert(hub, input).map_err(|e| e.1)?;
    if notify {
        let message = dispatched_notice(&task.title, &node_id, transport, &sid, result["trace_id"].as_str().unwrap_or_default());
        attention::post_to_main(hub, &task.bot, message, format!("task.{}.dispatched", task.id), None);
    }
    Ok(())
}

pub(super) fn dispatched_notice(title: &str, node_id: &str, transport: &str, sid: &str, trace_id: &str) -> String {
    format!(
        "【任务 · {title}】已在节点 {node_id}（{transport}）派发执行会话 {}，trace_id={trace_id}。远端进展会自动汇报。\n请核对结论后更新任务状态并向用户汇报{}。",
        if sid.is_empty() { "(待会话发布)" } else { sid },
        tasks::USER_REPLY_TASK_HINT,
    )
}

pub(super) fn blocked_notice(title: &str, reason: &str) -> String {
    format!(
        "【任务 · {title}】{reason}\n请调整计划或告诉用户{}。",
        tasks::USER_REPLY_TASK_HINT,
    )
}

pub(super) fn unblocked_notice(title: &str) -> String {
    format!(
        "【任务 · {title}】前置任务都已完成，可以继续推进。\n需要会话时用 kode_dispatch_task 派发，完成后向用户汇报{}。",
        tasks::USER_REPLY_TASK_HINT,
    )
}

pub(super) fn giveup_notice(title: &str, reason: &str) -> String {
    format!(
        "【任务 · {title}】{reason}。\n请改用可用节点或用 bot_task_update 标为 needs_user 并告诉用户{}。",
        tasks::USER_REPLY_TASK_HINT,
    )
}

fn retry_at(now: u64, attempts: u64) -> u64 {
    let backoff = RETRY_MS.saturating_mul(1u64.checked_shl(attempts.min(6) as u32).unwrap_or(u64::MAX)).min(MAX_RETRY_MS);
    now.saturating_add(backoff)
}

/// Claim queued work and release DAG-blocked work. Idempotent: only tasks
/// whose retry time arrived or whose gate just opened are touched.
pub(super) async fn tick(hub: &Arc<Hub>) {
    super::pa_dispatch::retry_pending(hub).await;
    let Ok(tasks) = tasks::view(hub, None) else {
        tracing::debug!("bot dispatch tick could not read tasks");
        return;
    };
    let statuses: BTreeMap<String, String> = tasks.iter().map(|t| (t.id.clone(), t.status.clone())).collect();
    let graph: BTreeMap<String, Vec<String>> = tasks.iter().map(|t| (t.id.clone(), string_list(&t.payload["depends_on"]))).collect();
    if let Err(e) = validate_dependencies(&graph) {
        tracing::debug!(error = %e, "task DAG invalid; status gate still applies");
    }
    let now = crate::now_ms();
    for task in tasks.into_iter().filter(|t| !matches!(t.status.as_str(), "done" | "cancelled")) {
        let state = task.payload["dispatch"]["state"].as_str().unwrap_or_default().to_owned();
        if task.payload["dispatch"]["intent"] == true {
            let intent = &task.payload["dispatch"];
            let ready = state == TaskDispatchState::Queued.as_str()
                || state == TaskDispatchState::Blocked.as_str()
                    && dependency_gate(&string_list(&task.payload["depends_on"]), &statuses).is_none();
            if ready && intent["receipt"].is_null()
                && intent["next_retry_at"].as_u64().unwrap_or(0) <= now
                && task.session_id.is_none() && task.session_uuid.is_none()
                && (intent["queue_if_offline"] != false || intent["pinned"] == true || intent["reason"].is_null())
            {
                if let Err(error) = run_intent(hub, &task.id, true).await {
                    tracing::debug!(%error, task_id = %task.id, "durable dispatch still pending");
                }
            }
        } else if state == TaskDispatchState::Blocked.as_str() {
            run_blocked(hub, &task, &statuses).await;
        } else if state == TaskDispatchState::Queued.as_str() {
            run_queued(hub, &task, now).await;
        }
    }
}

async fn run_blocked(hub: &Arc<Hub>, task: &TaskRecord, statuses: &BTreeMap<String, String>) {
    let deps = string_list(&task.payload["depends_on"]);
    if let Some(reason) = dependency_gate(&deps, statuses) {
        let reported = task.payload["dispatch"]["gate_reported"].as_str().unwrap_or_default();
        if reported == reason {
            return;
        }
        if let Err(e) = patch_dispatch(hub, task, json!({"gate_reported": reason}), None, Some(&reason)) {
            tracing::debug!(error = %e, "blocked task reason not updated");
            return;
        }
        attention::post_to_main(hub, &task.bot, blocked_notice(&task.title, &reason), format!("task.{}.blocked", task.id), None);
        return;
    }
    let request = task.payload["dispatch"]["request"].clone();
    if request.as_object().is_some_and(|o| !o.is_empty()) {
        let constraints: DispatchConstraints = serde_json::from_value(task.payload["dispatch"]["constraints"].clone()).unwrap_or_default();
        match dispatch(hub, Some(&task.id), &constraints, &request, false).await {
            Ok(result) if result["state"] == TaskDispatchState::Dispatched.as_str() => {
                if let Err(e) = apply_dispatched(hub, task, &result, true) {
                    tracing::debug!(error = %e, "blocked claim not applied");
                }
            }
            Ok(result) => tracing::debug!(task = %task.id, state = %result["state"], "blocked claim deferred"),
            Err(e) => tracing::debug!(error = %e, "blocked claim still has no node"),
        }
        return;
    }
    let patch = json!({"state": TaskDispatchState::Immediate.as_str(), "gate_reported": Value::Null});
    if let Err(e) = patch_dispatch(hub, task, patch, None, Some("前置任务已完成")) {
        tracing::debug!(error = %e, "blocked gate not released");
        return;
    }
    attention::post_to_main(hub, &task.bot, unblocked_notice(&task.title), format!("task.{}.unblocked", task.id), None);
}

async fn run_queued(hub: &Arc<Hub>, task: &TaskRecord, now: u64) {
    if task.payload["dispatch"]["next_retry_at"].as_u64().unwrap_or(0) > now {
        return;
    }
    let attempts = task.payload["dispatch"]["attempts"].as_u64().unwrap_or(0);
    if attempts >= MAX_ATTEMPTS {
        let reason = format!("派发重试已达上限（{MAX_ATTEMPTS} 次），需要人工处理");
        let patch = json!({"state": TaskDispatchState::Blocked.as_str(), "reason": reason.clone()});
        if let Err(e) = patch_dispatch(hub, task, patch, Some("waiting"), Some(&reason)) {
            tracing::debug!(error = %e, "dispatch retry ceiling not recorded");
        } else {
            attention::post_to_main(hub, &task.bot, giveup_notice(&task.title, &reason), format!("task.{}.dispatch_giveup", task.id), None);
        }
        return;
    }
    let request = task.payload["dispatch"]["request"].clone();
    if !request.is_object() || request.as_object().is_some_and(|o| o.is_empty()) {
        tracing::debug!(task = %task.id, "queued task has no dispatch request");
        return;
    }
    // A child queued by the lifecycle concurrency cap stays queued until the
    // parent has a free slot; the existing retry tick still owns the retry.
    if task.payload["dispatch"]["reason"] == "session_lifecycle_max_children" {
        let parent = task.payload["dispatch"]["parent_session_id"].as_str().unwrap_or_default();
        if !parent.is_empty() {
            let (_, admission) = crate::messaging::session_lifecycle::admission_for_parent(hub, parent);
            if admission == crate::messaging::session_lifecycle::Admission::Queue {
                let patch = json!({"attempts": attempts.saturating_add(1), "next_retry_at": retry_at(now, attempts)});
                if let Err(e) = patch_dispatch(hub, task, patch, None, None) {
                    tracing::debug!(error = %e, "lifecycle queue deferral not recorded");
                }
                return;
            }
        }
    }
    let constraints: DispatchConstraints = serde_json::from_value(task.payload["dispatch"]["constraints"].clone()).unwrap_or_default();
    match dispatch(hub, Some(&task.id), &constraints, &request, false).await {
        Ok(result) if result["state"] == TaskDispatchState::Dispatched.as_str() => {
            if let Err(e) = apply_dispatched(hub, task, &result, true) {
                tracing::debug!(error = %e, "queued claim not applied");
            }
        }
        Ok(result) => tracing::debug!(task = %task.id, state = %result["state"], "queued claim deferred"),
        Err(error) => {
            let patch = json!({"attempts": attempts.saturating_add(1), "next_retry_at": retry_at(now, attempts), "reason": error});
            if let Err(e) = patch_dispatch(hub, task, patch, None, Some("等待节点上线或负载释放后再派发")) {
                tracing::debug!(error = %e, "queued retry not recorded");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn candidate(node_id: &str) -> NodeCandidate {
        NodeCandidate {
            node_id: node_id.into(),
            transport: "direct".into(),
            online: true,
            os: "macos".into(),
            arch: "aarch64".into(),
            load_1m: Some(0.5),
            adb: true,
            workspaces: vec!["/work/palm-tools".into(), "palm-tools".into()],
            backends: vec!["claude".into()],
            capabilities: BTreeMap::new(),
            quota_pressure: 0.0,
            active_tasks: 0,
        }
    }

    fn constraints(f: impl FnOnce(&mut DispatchConstraints)) -> DispatchConstraints {
        let mut c = DispatchConstraints::default();
        f(&mut c);
        c
    }

    #[test]
    fn empty_candidates_have_no_decision() {
        assert!(select_node(&[], &DispatchConstraints::default()).is_none());
        assert_eq!(rejection_reasons(&[], &DispatchConstraints::default()), vec!["没有在线节点"]);
    }

    #[test]
    fn worker_inventory_quota_pressure_drives_node_selection() {
        // Shape written by worker_inventory::collect for a healthy node.
        let healthy = json!({
            "quota": {"pressure": 0.4, "backends": [{"backend": "claude", "rateLimited": false, "pressure": 0.4}]},
            "quota_pressure": 0.4,
            "quota_usage": [{"backend": "claude", "rateLimited": false, "pressure": 0.4}],
        });
        // A 429 backend saturates pressure even if no scalar was written.
        let limited = json!({
            "quota": {"pressure": 1.0, "backends": [{"backend": "gemini", "rateLimited": true, "pressure": 1.0}]},
            "quota_pressure": 1.0,
            "quota_usage": [{"backend": "gemini", "rateLimited": true, "pressure": 1.0}],
        });
        let mixed = json!({"quota":{"pressure":1.0,"backends":[{"backend":"gemini","rateLimited":true},{"backend":"codex","pressure":0.2}]}});
        assert_eq!(backend_pressure(&mixed, Some("codex")), 0.2);
        assert_eq!(backend_pressure(&mixed, Some("gemini")), 1.0);
        assert_eq!(quota_pressure(&healthy), 0.4);
        assert_eq!(quota_pressure(&limited), 1.0);
        assert_eq!(quota_pressure(&json!({"quota": {"backends": [{"rateLimited": true}]}})), 1.0);
        assert_eq!(quota_pressure(&json!({})), 0.0);

        let mut hot = candidate("hot");
        hot.quota_pressure = quota_pressure(&healthy);
        let mut blocked = candidate("rate-limited");
        blocked.quota_pressure = quota_pressure(&limited);
        assert!(hard_reject(&blocked, &DispatchConstraints::default()).unwrap().contains("配额已用尽"));
        let d = select_node(&[blocked, hot.clone()], &DispatchConstraints::default()).unwrap();
        assert_eq!(d.node_id, "hot");
        assert!(d.reasons.iter().any(|r| r.contains("配额压力 0.40 扣 120 分")));
    }

    #[test]
    fn scoring_prefers_low_load_and_quota() {
        let mut busy = candidate("busy");
        busy.load_1m = Some(4.0);
        busy.quota_pressure = 0.7;
        busy.active_tasks = 2;
        let idle = candidate("idle");
        let d = select_node(&[busy, idle.clone()], &DispatchConstraints::default()).unwrap();
        assert_eq!(d.node_id, "idle");
        assert!(d.score > 900);
        assert!(d.reasons.iter().any(|r| r.contains("得分")));
        assert!(serde_json::to_value(&d).unwrap()["reasons"].is_array(), "reasons must serialize");
    }

    #[test]
    fn preferred_node_wins_over_a_better_load() {
        let preferred = candidate("preferred");
        let mut faster = candidate("faster");
        faster.load_1m = Some(0.0);
        let c = constraints(|c| c.preferred_node = Some("preferred".into()));
        let d = select_node(&[faster, preferred], &c).unwrap();
        assert_eq!(d.node_id, "preferred");
        assert!(d.reasons.iter().any(|r| r.contains("preferred_node")));
    }

    #[test]
    fn every_hard_constraint_rejects() {
        let base = candidate("node-1");
        let c = DispatchConstraints::default();
        assert!(select_node(&[base.clone()], &c).is_some());
        let cases: Vec<(DispatchConstraints, NodeCandidate, &str)> = vec![
            (constraints(|c| c.os = Some("linux".into())), base.clone(), "系统"),
            (constraints(|c| c.arch = Some("x86_64".into())), base.clone(), "架构"),
            (constraints(|c| c.backend = Some("codex".into())), base.clone(), "Backend"),
            (constraints(|c| c.requires_adb = Some(true)), NodeCandidate { adb: false, ..base.clone() }, "ADB"),
            (constraints(|c| c.workspace = Some("other-repo".into())), base.clone(), "工作区"),
            (constraints(|c| c.max_load_1m = Some(0.1)), base.clone(), "负载"),
            (constraints(|c| c.max_load_1m = Some(1.0)), NodeCandidate { load_1m: None, ..base.clone() }, "负载未知"),
            (c.clone(), NodeCandidate { online: false, ..base.clone() }, "在线"),
            (c.clone(), NodeCandidate { active_tasks: MAX_ACTIVE_TASKS, ..base.clone() }, "满载"),
            (c, NodeCandidate { quota_pressure: 1.0, ..base }, "配额"),
        ];
        for (c, cand, expect) in cases {
            let reason = hard_reject(&cand, &c).unwrap_or_default();
            assert!(reason.contains(expect), "expected {expect} in {reason:?}");
            assert!(select_node(&[cand], &c).is_none());
        }
    }

    #[test]
    fn a_full_directory_queues() {
        let full: Vec<NodeCandidate> = (0..3).map(|i| NodeCandidate { node_id: format!("n{i}"), active_tasks: MAX_ACTIVE_TASKS, ..candidate("n") }).collect();
        assert!(select_node(&full, &DispatchConstraints::default()).is_none());
        let reasons = rejection_reasons(&full, &DispatchConstraints::default());
        assert_eq!(reasons.len(), 3);
        assert!(reasons.iter().all(|r| r.contains("满载")));
    }

    #[test]
    fn workspace_matching_and_backend_capabilities() {
        assert!(workspace_eq("/work/palm-tools", "palm-tools"));
        assert!(!workspace_eq("/work/palm-tools", "other"));
        let mut c = candidate("n");
        c.workspaces = vec!["/work/palm-tools".into()];
        c.capabilities = collect_backends(&json!({"backends":[{"key":"claude","capabilities":{"headless":true}}]})).1;
        let d = select_node(&[c], &constraints(|x| { x.workspace = Some("palm-tools".into()); x.backend = Some("claude".into()) })).unwrap();
        assert_eq!(d.node_id, "n");
        assert!(d.reasons.iter().any(|r| r.contains("Backend claude")));
    }

    #[test]
    fn dag_validation_catches_self_cycles_and_missing_nodes() {
        let ok: BTreeMap<String, Vec<String>> = BTreeMap::from([
            ("a".into(), vec![]),
            ("b".into(), vec!["a".into()]),
            ("c".into(), vec!["a".into(), "b".into()]),
        ]);
        assert!(validate_dependencies(&ok).is_ok());
        let self_dep = BTreeMap::from([("a".into(), vec!["a".into()])]);
        assert!(validate_dependencies(&self_dep).unwrap_err().contains("自己"));
        let missing = BTreeMap::from([("a".into(), vec!["ghost".into()])]);
        assert!(validate_dependencies(&missing).unwrap_err().contains("不存在"));
        let cycle = BTreeMap::from([("a".into(), vec!["b".into()]), ("b".into(), vec!["c".into()]), ("c".into(), vec!["a".into()])]);
        assert!(validate_dependencies(&cycle).unwrap_err().contains("环"));
    }

    #[test]
    fn gate_cancels_blocks_and_releases() {
        let deps = vec!["a".into(), "b".into()];
        let status = |a: &str, b: &str| BTreeMap::from([("a".into(), a.into()), ("b".into(), b.into())]);
        assert!(dependency_gate(&deps, &status("done", "done")).is_none());
        assert!(dependency_gate(&deps, &status("done", "in_progress")).unwrap().contains("等待"));
        assert!(dependency_gate(&deps, &status("done", "cancelled")).unwrap().contains("取消"));
        assert!(dependency_gate(&[], &BTreeMap::new()).is_none());
        assert!(dependency_gate(&["ghost".into()], &BTreeMap::new()).unwrap().contains("等待"));
    }

    #[test]
    fn create_body_normalizes_declarative_requests() {
        let request = json!({"title":"修复","task":"跑测试","backend":"claude","workspace":"palm-tools","trace_id":"trace-1"});
        let c = constraints(|c| c.workspace = Some("palm-tools".into()));
        let body = create_body(&request, &c, Some(&candidate("n1")), Some("task-9"), "trace-1");
        assert_eq!(body["backend_key"], "claude");
        assert_eq!(body["prompt"], "跑测试");
        assert_eq!(body["cwd"], "/work/palm-tools");
        assert_eq!(body["trace_id"], "trace-1");
        assert!(body["idempotency_key"].as_str().unwrap().starts_with("dispatch-"));
        let native = create_body(&json!({"backend_key":"codex","prompt":"go"}), &DispatchConstraints::default(), None, None, "trace-2");
        assert_eq!(native["backend_key"], "codex");
        assert_eq!(native["prompt"], "go");
        assert!(native.get("cwd").is_none());
    }

    #[test]
    fn idempotency_and_cursors_are_stable() {
        let request = json!({"prompt":"do it"});
        assert_eq!(idempotency_key(&request, Some("task-1"), "tr"), idempotency_key(&request, Some("task-1"), "tr"));
        assert_eq!(idempotency_key(&json!({"idempotency_key":"my.key-1"}), None, "tr"), "my.key-1");
        assert!(retry_at(1_000, 8) - 1_000 <= MAX_RETRY_MS);
        assert_eq!(string_list(&json!(["a", 3, "b"])), vec!["a", "b"]);
    }

    #[test]
    fn scheduler_notices_carry_the_shared_user_reply_task_hint() {
        let dispatched = dispatched_notice("发布新版本", "n1", "direct", "s1", "trace-1");
        let blocked = blocked_notice("发布新版本", "等待前置任务完成：task-a");
        let unblocked = unblocked_notice("发布新版本");
        let giveup = giveup_notice("发布新版本", "派发重试已达上限（8 次），需要人工处理");
        for notice in [&dispatched, &blocked, &unblocked, &giveup] {
            assert!(notice.contains("【任务 · 发布新版本】"), "{notice}");
            assert!(notice.contains(tasks::USER_REPLY_TASK_HINT), "{notice}");
        }
        assert!(dispatched.contains("(待会话发布)") == false && dispatched_notice("发布新版本", "n1", "direct", "", "trace-1").contains("(待会话发布)"));
        assert!(blocked.contains("等待前置任务完成：task-a"));
        assert!(unblocked.contains("kode_dispatch_task"));
        assert!(giveup.contains("派发重试已达上限（8 次），需要人工处理"));
    }
}
