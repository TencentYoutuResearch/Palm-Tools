//! Partner (bot) orchestration tools built on `node_directory` + `kode.json/v1`.
//!
//! Split out of `session_tools.rs` to keep each module focused: this file owns
//! cross-node inventory/workspace discovery, remote session control, declarative
//! dispatch, structured handoff, and the `device × workspace × action` policy
//! gate. All new wire fields are additive payload keys; no SQLite migration.

use super::{policy, scheduler, session_tools::CallerCtx, store, tasks, Error, Result};
use crate::messaging::{bots, handoff, Hub};
use axum::http::StatusCode;
use kode_protocol::{DispatchConstraints, TaskDispatchState, PROTOCOL_NAME};
use serde_json::{json, Value};
use std::sync::Arc;

const NODE_TOOLS: &[&str] = &[
    "kode_node_inventory",
    "kode_node_workspaces",
    "kode_node_session_respond",
    "kode_node_session_control",
];
const BOT_TOOLS: &[&str] = &["kode_dispatch_task", "kode_handoff"];

pub(super) fn definitions(has_bot: bool) -> Vec<Value> {
    let mut tools = vec![
        json!({
            "name": "kode_node_inventory",
            "description": "Read resources, load, CLI backends, ADB and capabilities of a node; omit node_id to summarize every online node.",
            "inputSchema": {
                "type": "object",
                "properties": {"node_id": {"type": "string", "minLength": 1}},
                "additionalProperties": false
            }
        }),
        json!({
            "name": "kode_node_workspaces",
            "description": "List registered workspaces (name, id, absolute cwd) on a node for cross-device session dispatch.",
            "inputSchema": {
                "type": "object",
                "properties": {"node_id": {"type": "string", "minLength": 1}},
                "required": ["node_id"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "kode_node_session_respond",
            "description": "Answer a remote session's question or approve/reject its proposed plan.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "node_id": {"type": "string", "minLength": 1},
                    "session_id": {"type": "string", "minLength": 1},
                    "kind": {"type": "string", "enum": ["answer", "plan_response"]},
                    "body": {"type": "string", "minLength": 1}
                },
                "required": ["node_id", "session_id", "kind", "body"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "kode_node_session_control",
            "description": "Set a remote session's permission mode or model.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "node_id": {"type": "string", "minLength": 1},
                    "session_id": {"type": "string", "minLength": 1},
                    "op": {"type": "string", "enum": ["mode", "model"]},
                    "body": {"type": "string", "minLength": 1},
                    "approval_id": {"type": "string", "description": "Approved policy ticket id for step-up replay"}
                },
                "required": ["node_id", "session_id", "op", "body"],
                "additionalProperties": false
            }
        }),
    ];
    if has_bot {
        tools.extend([
            json!({
                "name": "kode_dispatch_task",
                "description": "Declaratively dispatch a task: score online nodes by constraints, honor DAG dependencies, queue when offline, create the session idempotently and bind it to the bot task board.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "title": {"type": "string"},
                        "task": {"type": "string", "description": "Initial assignment text"},
                        "task_type": {"type": "string", "description": "Task type for applicable verification rules"},
                        "idempotency_key": {"type": "string", "description": "Reuse this key to check or retry the same dispatch. Supply a key when dispatching without a task_id if the call may need to be retried."},
                        "task_id": {"type": "string", "description": "Existing board task short_id or full task ID; omit to create a task"},
                        "depends_on": {"type": "array", "items": {"type": "string"}, "description": "Existing task short IDs or full task IDs that must be done first"},
                        "trace_id": {"type": "string"},
                        "queue_if_offline": {"type": "boolean"},
                        "preferred_node": {"type": "string"},
                        "os": {"type": "string"},
                        "arch": {"type": "string"},
                        "backend": {"type": "string"},
                        "requires_adb": {"type": "boolean"},
                        "workspace": {"type": "string"},
                        "max_load_1m": {"type": "number", "minimum": 0},
                        "permission_mode": {"type": "string", "enum": ["plan", "default", "acceptEdits", "bypassPermissions"]},
                        "approval_id": {"type": "string", "description": "Approved policy ticket id for step-up replay"}
                    },
                    "additionalProperties": false
                }
            }),
            json!({
                "name": "kode_handoff",
                "description": "Hand a conversation over to another node/backend, optionally with bounded git context; returns the new session, transport and trace id.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "source_session_id": {"type": "string"},
                        "source_runtime": {"type": "string", "enum": ["gui", "dsh"]},
                        "target_runtime": {"type": "string", "enum": ["gui", "dsh"]},
                        "profile_id": {"type": "string"},
                        "request_id": {"type": "string"},
                        "brief": {"type": "string"},
                        "source_cwd": {"type": "string"},
                        "source_node_id": {"type": "string"},
                        "target_node_id": {"type": "string"},
                        "target_backend": {"type": "string"},
                        "target_cwd": {"type": "string"},
                        "include_git_context": {"type": "boolean"},
                        "task_id": {"type": "string", "description": "Existing task short_id or full task ID to associate with the handoff"},
                        "trace_id": {"type": "string"},
                        "approval_id": {"type": "string", "description": "Approved policy ticket id for step-up replay"}
                    },
                    "required": ["source_session_id"],
                    "additionalProperties": false
                }
            }),
        ]);
    }
    tools
}

pub(super) fn owns(name: &str) -> bool {
    NODE_TOOLS.contains(&name) || BOT_TOOLS.contains(&name)
}

fn bad(msg: impl Into<String>) -> Error {
    Error(StatusCode::BAD_REQUEST, msg.into())
}

fn forbidden(msg: impl Into<String>) -> Error {
    Error(StatusCode::FORBIDDEN, msg.into())
}

fn gateway(msg: impl Into<String>) -> Error {
    Error(StatusCode::BAD_GATEWAY, msg.into())
}

fn required<'a>(args: &'a Value, key: &str) -> Result<&'a str> {
    args[key]
        .as_str()
        .map(str::trim)
        .filter(|v| !v.is_empty() && !matches!(*v, "." | ".."))
        .ok_or_else(|| bad(format!("{key} must be a non-empty string")))
}

fn workspace_of(args: &Value) -> &str {
    ["workspace", "cwd", "target_cwd"]
        .iter()
        .find_map(|key| args[*key].as_str())
        .unwrap_or_default()
}

/// Result of evaluating the device × workspace × action policy gate.
pub(super) enum GateOutcome {
    /// Permitted to proceed; `effective_permission` is the policy-clamped ceiling
    /// (for bot callers) and must be forwarded as the request's permission mode.
    Allow { effective_permission: Option<String> },
    /// Blocked pending user/step-up approval; return this ticket payload directly.
    Ticket(Value),
}

/// Evaluate `(node, workspace, op)` policies before any mutating tool runs.
pub(super) fn gate_pa_delegation(
    hub: &Hub,
    bot: &bots::Bot,
    node: &str,
    workspace: &str,
    requested: &str,
    pending: Value,
) -> Result<GateOutcome> {
    let op = "kode_sessions_create";
    let mut decision = policy::evaluate(bot, node, workspace, op, requested).map_err(forbidden)?;
    let rank = |mode: &str| bots::PERMISSION_MODES.iter().position(|candidate| *candidate == mode);
    let requested = if requested == "bypass" { "bypassPermissions" } else { requested };
    if requested == "bypassPermissions" || rank(requested) > rank(&decision.effective_permission) {
        decision.approval_required = true;
        decision.step_up = Some("user_approval".into());
        decision.reason = format!(
            "PA requested {requested}; this partner can run at {}",
            decision.effective_permission
        );
        if let Some(id) = pending["approval_id"].as_str() {
            let _review = hub.ext.approval_gate.lock();
            let mut ticket = hub.ext.store.task(id)?
                .ok_or_else(|| forbidden("Unknown PA approval ticket"))?;
            let saved = &ticket.payload["pending_action"];
            let mut request = pending.clone();
            request.as_object_mut().map(|fields| fields.remove("approval_id"));
            if ticket.bot != bot.id || saved["approved"] != true || saved["consumed"] == true
                || saved["op"] != op || saved["node_id"] != node || saved["workspace"] != workspace
                || saved["request"] != request
            {
                return Err(forbidden("PA approval does not match this request"));
            }
            ticket.payload["pending_action"]["consumed"] = json!(true);
            hub.ext.store.save_task(&ticket)?;
            return Ok(GateOutcome::Allow {
                effective_permission: Some(decision.effective_permission),
            });
        }
        let id = policy::create_approval(hub, bot, &decision, op, node, workspace, pending)
            .map_err(forbidden)?;
        return Ok(GateOutcome::Ticket(json!({
            "status":"approval_required", "approval_id":id,
            "effective_permission":decision.effective_permission, "reason":decision.reason
        })));
    }
    gate(hub, Some(bot), node, workspace, op, Some(requested), pending)
}

pub(super) fn gate(
    hub: &Hub,
    bot: Option<&bots::Bot>,
    node_id: &str,
    workspace: &str,
    op: &str,
    requested_permission: Option<&str>,
    pending: Value,
) -> Result<GateOutcome> {
    let Some(bot) = bot else {
        return Ok(GateOutcome::Allow { effective_permission: None });
    };
    let node_id = if node_id.is_empty() { "local" } else { node_id };
    let requested = requested_permission.unwrap_or(&bot.permission_ceiling);
    let decision = policy::evaluate(bot, node_id, workspace, op, requested)
        .map_err(forbidden)?;
    if !decision.approval_required {
        return Ok(GateOutcome::Allow {
            effective_permission: Some(decision.effective_permission),
        });
    }
    // Replaying an approved action requires a persisted ticket owned by this
    // bot, approved by the user, unconsumed, and matching the exact (op, node,
    // workspace) tuple. Untrusted caller fields like `args["approved"]` are
    // never trusted.
    if let Some(approval_id) = pending["approval_id"].as_str().filter(|s| !s.is_empty()) {
        if let Some(mut ticket) = hub.ext.store.task(approval_id).ok().flatten() {
            let pa = &ticket.payload["pending_action"];
            if ticket.bot == bot.id
                && pa["approved"] == true
                && pa["consumed"] != true
                && pa["op"] == op
                && pa["node_id"] == node_id
                && pa["workspace"] == workspace
            {
                ticket.payload["pending_action"]["consumed"] = json!(true);
                ticket.updated = crate::now_ms();
                let _ = hub.ext.store.save_task(&ticket);
                return Ok(GateOutcome::Allow {
                    effective_permission: Some(decision.effective_permission),
                });
            }
        }
    }
    let id = policy::create_approval(hub, bot, &decision, op, node_id, workspace, pending)
        .map_err(gateway)?;
    Ok(GateOutcome::Ticket(json!({
        "status": "needs_user",
        "approval_id": id,
        "op": op,
        "node_id": node_id,
        "workspace": workspace,
        "step_up": decision.step_up,
        "permission_ceiling": decision.effective_permission,
        "note": "已在任务板创建审批单，用户批准后请用原参数并带上 approval_id 重新发起。",
    })))
}

fn parse_constraints(args: &Value) -> DispatchConstraints {
    let text = |key: &str| args[key].as_str().map(str::to_owned).filter(|s| !s.is_empty());
    DispatchConstraints {
        preferred_node: text("preferred_node").or_else(|| text("node_id")),
        os: text("os"),
        arch: text("arch"),
        backend: text("backend").or_else(|| text("agent")),
        requires_adb: args["requires_adb"].as_bool(),
        workspace: text("workspace"),
        max_load_1m: args["max_load_1m"].as_f64(),
    }
}

fn depends_on(args: &Value) -> Option<Vec<String>> {
    args["depends_on"].as_array().map(|items| {
        items
            .iter()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .take(32)
            .collect()
    })
}

/// Resolve a workspace name / id / path against a node's workspace listing.
/// Old nodes returned a bare array; newer ones wrap it in `{"workspaces":[]}`.
pub(super) fn resolve_remote_cwd(value: &Value, wanted: &str) -> Option<String> {
    let list = value
        .get("workspaces")
        .and_then(Value::as_array)
        .or_else(|| value.as_array())?;
    let needle = wanted.trim();
    let entry = list.iter().find(|item| {
        ["id", "name", "title", "cwd", "path", "dir", "directory"]
            .iter()
            .any(|key| item[key].as_str() == Some(needle))
            || item.as_str() == Some(needle)
    })?;
    ["cwd", "path", "dir", "directory", "absolute_path", "root"]
        .iter()
        .find_map(|key| entry[*key].as_str())
        .or_else(|| entry.as_str())
        .filter(|p| crate::messaging::model::portable_absolute(p))
        .map(str::to_owned)
}

/// Bridge session ids are numeric on local/direct hosts and opaque strings on
/// cloud workers; normalize both without inventing a new wire shape.
pub(super) fn session_id_from_created(value: &Value) -> Option<String> {
    for key in ["id", "session_id", "sessionId", "session_uuid", "uuid"] {
        if let Some(id) = value[key].as_str() {
            if !id.is_empty() {
                return Some(id.to_owned());
            }
        }
        if let Some(id) = value[key].as_u64() {
            return Some(id.to_string());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn remote_creation_and_handoff_keep_the_callers_child_edges_without_tasks() {
        let root = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "remote-create-test".into());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap();
        let app = axum::Router::new().route("/api/v1/sessions", axum::routing::post(|axum::Json(body): axum::Json<Value>| async move {
            let handoff = body["idempotency_key"].as_str().is_some_and(|key| key.starts_with("handoff:"));
            let linked = body["idempotency_key"] == "remote-create-linked";
            axum::Json(json!({"id": if handoff { 43 } else if linked { 44 } else { 42 }, "runtime": "gui"}))
        }));
        let worker = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let hub = Hub::open_with_agent_home(crate::messaging::Config {
            node_id: "creation-source".into(),
            database: root.path().join("messages.sqlite"),
            peers: vec![crate::messaging::Peer {
                node_id: "creation-target".into(), url: Some(format!("http://{port}")),
                link_token: "fixture-only".repeat(3), ssh: None,
            }],
        }, &ctx, root.path().join("agent-home")).unwrap();
        let caller = super::super::session_tools::CallerCtx {
            session_id: "source-session".into(), runtime: "dsh".into(), runtime_id: Some(7),
            cwd: None, backend_key: Some("codex".into()), permission_mode: None,
        };
        let arguments = json!({
            "node_id": "creation-target", "title": "Remote fixture",
            "task": "Check child ownership", "cwd": root.path(), "idempotency_key": "remote-create",
        });
        let create = || super::super::session_tools::exec_sessions_create(&hub, &ctx, &caller, None, &arguments, None);
        let result = create().await.unwrap_or_else(|error| panic!("create failed: {} {}", error.0, error.1));
        assert_eq!(result["session"]["id"], 42);
        let tree = hub.store.document(crate::messaging::session_tree::DOCUMENT).unwrap();
        let edge = &tree["value"]["links"]["creation-target:42"];
        assert_eq!(edge["parent"], "source-session");
        assert_eq!(edge["parent_id"], 7);
        assert_eq!(edge["child_node_id"], "creation-target");
        assert_eq!(edge["kind"], "helper");
        assert_eq!(create().await.unwrap_or_else(|error| panic!("retry failed: {} {}", error.0, error.1)), result);
        assert_eq!(hub.store.document(crate::messaging::session_tree::DOCUMENT).unwrap(), tree);
        let request = serde_json::from_value(json!({
            "source_session_id": "source-session", "source_runtime": "dsh",
            "target_runtime": "gui", "profile_id": "builtin-codex",
            "request_id": "remote-handoff", "brief": "Continue the fixture work",
            "source_cwd": root.path(), "target_cwd": root.path(),
            "target_node_id": "creation-target", "target_backend": "codex",
        })).unwrap();
        let result = handoff::execute(hub.clone(), request).await.unwrap();
        assert_eq!(result["sessionId"], "43");
        let tree = hub.store.document(crate::messaging::session_tree::DOCUMENT).unwrap();
        let edge = &tree["value"]["links"]["creation-target:43"];
        assert_eq!(edge["parent"], "source-session");
        assert_eq!(edge["child_node_id"], "creation-target");
        assert_eq!(edge["kind"], "helper");
        let bot = dispatch_bot(&hub);
        let task = tasks::upsert(&hub, tasks::Input {
            bot: Some(bot.id.clone()),
            title: Some("Remote board task".into()),
            ..Default::default()
        }).unwrap_or_else(|error| panic!("task setup failed: {} {}", error.0, error.1));
        let short_id = tasks::short_id(&task.id);
        let mut linked = arguments.clone();
        linked["idempotency_key"] = json!("remote-create-linked");
        linked["task_id"] = json!(&short_id);
        let linked_result = super::super::session_tools::exec_sessions_create(
            &hub, &ctx, &caller, Some(&bot), &linked, None,
        ).await.unwrap_or_else(|error| panic!("linked create failed: {} {}", error.0, error.1));
        assert_eq!(linked_result["task_id"], task.id);
        assert_eq!(linked_result["short_id"], short_id);
        let saved = hub.ext.store.task(&task.id).unwrap().unwrap();
        assert_eq!(saved.payload["session_node_id"], "creation-target");
        assert_eq!(saved.session_uuid.as_deref(), Some("44"));
        let handoff = exec_handoff(&hub, &caller, Some(&bot), &json!({
            "source_cwd": root.path(), "target_cwd": root.path(),
            "target_node_id": "creation-target", "target_backend": "codex",
            "profile_id": "builtin-codex", "request_id": "short-id-handoff",
            "brief": "Continue the board task", "task_id": short_id,
            "trace_id": "trace-short-handoff",
        })).await.unwrap_or_else(|error| panic!("handoff failed: {} {}", error.0, error.1));
        assert_eq!(handoff["handoff"]["task_id"], task.id);
        let saved = hub.ext.store.task(&task.id).unwrap().unwrap();
        assert_eq!(saved.payload["trace_id"], "trace-short-handoff");
        assert_eq!(saved.payload["session_node_id"], "creation-target");

        let queued = tasks::upsert(&hub, tasks::Input {
            bot: Some(bot.id.clone()), title: Some("Queue board task".into()), ..Default::default()
        }).unwrap_or_else(|error| panic!("task setup failed: {} {}", error.0, error.1));
        let dispatch = exec_dispatch_task(&hub, Some(&bot), &json!({
            "task_id": tasks::short_id(&queued.id), "depends_on": [short_id],
            "preferred_node": "creation-target", "title": "Queue board task",
        })).await.unwrap_or_else(|error| panic!("dispatch failed: {} {}", error.0, error.1));
        assert_eq!(dispatch["task_id"], queued.id);
        let saved = hub.ext.store.task(&queued.id).unwrap().unwrap();
        assert_eq!(saved.payload["depends_on"], json!([task.id]));
        assert_eq!(saved.payload["dispatch"]["state"], "blocked");
        worker.abort();
    }

    fn dispatch_fixture(dir: &std::path::Path) -> (Arc<crate::Ctx>, Arc<Hub>, crate::cloud_sync::CloudSyncManager) {
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let hub = Hub::open_with_agent_home(
            crate::messaging::Config {
                node_id: "local-dispatch-fixture".into(),
                database: dir.join("fixture.sqlite"),
                peers: vec![],
            },
            &ctx,
            dir.join("agent-home"),
        ).unwrap();
        // Ctx holds only a Weak. Keep this manager alive so the test cannot
        // discover live account devices and dispatch outside its local server.
        let cloud = crate::cloud_sync::CloudSyncManager::isolated_for_test(
            ctx.clone(), dir.join("cloud.json"),
        );
        (ctx, hub, cloud)
    }

    fn dispatch_bot(hub: &Hub) -> bots::Bot {
        hub.store.save_document("bots", 0, json!({"bots": [{
            "id": "kit", "name": "Kit", "backend_key": "codex",
            "main_session": {"session_id": "session-main", "runtime": "dsh"},
        }]})).unwrap();
        bots::roster(hub).unwrap().1.bots.remove(0)
    }

    #[tokio::test]
    async fn dispatch_check_binds_durable_receipt_after_restart_once() {
        let dir = tempfile::tempdir().unwrap();
        let (ctx, hub, _cloud) = dispatch_fixture(dir.path());
        let bot = dispatch_bot(&hub);
        let key = "dispatch-create-repair";
        let published = ctx.runtimes.publish(&ctx, serde_json::from_value(json!({
            "runtime": "dsh", "boot_id": "test-boot",
            "sessions": [{"session_id": "child-exact", "dto": {}, "events": []}],
        })).unwrap()).unwrap();
        let id = published["sessions"][0]["id"].as_u64().unwrap();
        let task = tasks::upsert(&hub, tasks::Input {
            bot: Some(bot.id),
            title: Some("Interrupted dispatch".into()),
            dispatch: Some(json!({
                "intent": true, "state": "queued", "node_id": hub.node_id(),
                "request": {"idempotency_key": key},
                "receipt": {
                    "idempotency_key": key, "state": "dispatched", "node_id": hub.node_id(),
                    "session": {"id": id, "runtime": "dsh", "runtime_session_id": "child-exact"},
                },
            })),
            ..Default::default()
        }).unwrap_or_else(|error| panic!("{}", error.1));
        assert!(task.session_id.is_none() && task.session_uuid.is_none());
        drop(hub);
        drop(ctx);

        let (_ctx, hub, _cloud) = dispatch_fixture(dir.path());
        tasks::check(&hub, crate::now_ms());
        let task = hub.ext.store.task(&task.id).unwrap().unwrap();
        assert_eq!(task.session_id, Some(id));
        assert_eq!(task.session_uuid.as_deref(), Some("child-exact"));
        let tree = hub.store.document(crate::messaging::session_tree::DOCUMENT).unwrap();
        assert_eq!(tree["value"]["links"]["child-exact"]["child_id"], id);
        assert_eq!(tree["value"]["links"]["child-exact"]["parent"], "session-main");
        assert_eq!(bots::roster(&hub).unwrap().1.adopted["child-exact"], "kit");
        let roster = hub.store.document("bots").unwrap();
        tasks::check(&hub, crate::now_ms());
        assert_eq!(hub.store.document(crate::messaging::session_tree::DOCUMENT).unwrap(), tree);
        assert_eq!(hub.store.document("bots").unwrap(), roster);
    }

    #[tokio::test]
    async fn dispatch_retry_reuses_creation_after_cancellation_and_lost_http_receipt() {
        use axum::response::IntoResponse;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::Duration;

        let dir = tempfile::tempdir().unwrap();
        let (ctx, hub, _cloud) = dispatch_fixture(dir.path());
        let bot = dispatch_bot(&hub);
        ctx.runtimes.publish(&ctx, serde_json::from_value(json!({
            "runtime": "dsh", "boot_id": "test-boot", "sessions": [],
        })).unwrap()).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        *ctx.listen_addr.lock() = Some(listener.local_addr().unwrap());

        let posts = Arc::new(AtomicUsize::new(0));
        let allow_failure = Arc::new(tokio::sync::Notify::new());
        let receipt_saved = Arc::new(tokio::sync::Notify::new());
        let response = {
            let (posts, allow_failure, receipt_saved) = (posts.clone(), allow_failure.clone(), receipt_saved.clone());
            let ctx = ctx.clone();
            move |axum::Json(body): axum::Json<Value>| {
                let (posts, allow_failure, receipt_saved) = (posts.clone(), allow_failure.clone(), receipt_saved.clone());
                let ctx = ctx.clone();
                async move {
                    let attempt = posts.fetch_add(1, Ordering::SeqCst);
                    let result = crate::hosted_sessions::create_dispatched_session(ctx, body).await;
                    match result {
                        Ok(receipt) if attempt == 0 => {
                            assert_eq!(receipt["runtime_session_id"], "created-once");
                            receipt_saved.notify_one();
                            allow_failure.notified().await;
                            StatusCode::GATEWAY_TIMEOUT.into_response()
                        }
                        Ok(receipt) => axum::Json(receipt).into_response(),
                        Err(error) => error.into_response(),
                    }
                }
            }
        };
        let app = axum::Router::new().route("/api/v1/sessions", axum::routing::put(response));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let args = json!({"preferred_node": hub.node_id(), "title": "Lost receipt", "idempotency_key": "retry"});
        let inflight = {
            let (hub, bot, args) = (hub.clone(), bot.clone(), args.clone());
            tokio::spawn(async move { exec_dispatch_task(&hub, Some(&bot), &args).await })
        };

        let batch = ctx.runtimes.claim_wait("dsh", "test-boot", Duration::from_secs(10)).await.unwrap();
        let command = &batch["commands"][0];
        let pending = hub.ext.store.tasks(Some(&bot.id), u64::MAX).unwrap();
        assert_eq!(pending.len(), 1);
        assert!(pending[0].session_uuid.is_none());
        assert!(pending[0].payload["dispatch"]["pinned"] == true);
        let published = ctx.runtimes.publish(&ctx, serde_json::from_value(json!({
            "runtime": "dsh", "boot_id": "test-boot",
            "sessions": [{"session_id": "created-once", "dto": {}, "events": []}],
        })).unwrap()).unwrap();
        let numeric = published["sessions"][0]["id"].as_u64().unwrap();
        ctx.runtimes.settle("dsh", "test-boot", command["id"].as_str().unwrap(), json!({
            "value": {"id": numeric, "runtime_session_id": "created-once"},
        })).unwrap();
        let input = ctx.runtimes.claim_wait("dsh", "test-boot", Duration::from_secs(5)).await.unwrap();
        assert_eq!(input["commands"][0]["kind"], "input");
        ctx.runtimes.settle("dsh", "test-boot", input["commands"][0]["id"].as_str().unwrap(), json!({
            "value": {"ok": true},
        })).unwrap();
        tokio::time::timeout(Duration::from_secs(10), receipt_saved.notified()).await.unwrap();
        inflight.abort();
        assert!(matches!(inflight.await, Err(error) if error.is_cancelled()));
        allow_failure.notify_one();

        let result = exec_dispatch_task(&hub, Some(&bot), &args).await.unwrap_or_else(|error| panic!("{}", error.1));
        assert_eq!(result["state"], "dispatched");
        assert_eq!(result["task_id"], pending[0].id);
        assert_eq!(result["session"]["runtime_session_id"], "created-once");
        let task = hub.ext.store.task(&pending[0].id).unwrap().unwrap();
        assert_eq!(task.session_uuid.as_deref(), Some("created-once"));
        assert_eq!(task.session_id, Some(numeric));
        assert_eq!(posts.load(Ordering::SeqCst), 2);
        let cached = exec_dispatch_task(&hub, Some(&bot), &args).await.unwrap_or_else(|error| panic!("{}", error.1));
        assert_eq!(cached["session"], result["session"]);
        assert_eq!(posts.load(Ordering::SeqCst), 2);
        let batch = ctx.runtimes.claim_wait("dsh", "test-boot", Duration::from_millis(50)).await.unwrap();
        assert_eq!(batch["commands"], json!([]));
        server.abort();
    }

    #[tokio::test]
    async fn local_dispatch_persists_and_projects_adopted_children() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        let node = "local-00000000000000000000000000000001";
        let hub = Hub::open_with_agent_home(
            crate::messaging::Config {
                node_id: node.into(), database: dir.path().join("workbench.sqlite"), peers: vec![],
            },
            &ctx,
            dir.path().join("agent-home"),
        ).unwrap();
        let cloud = crate::cloud_sync::CloudSyncManager::isolated_for_test(
            ctx.clone(), dir.path().join("cloud.json"),
        );
        let canonical = cloud.installation_id();
        for local in [None, Some(""), Some("local"), Some("self"), Some(node), Some(canonical.as_str())] {
            assert!(hub.is_local_node(local));
        }
        assert!(!hub.is_local_node(Some("node-other")));
        hub.store.save_document("bots", 0, json!({"bots": [{
            "id": "kit", "name": "Kit", "backend_key": "codex",
            "main_session": {"session_id": "session-main", "runtime": "dsh"},
        }]})).unwrap();

        let sessions = ["session-main", "mobile-new", "mobile-legacy", "mobile-create"].map(|key| json!({
            "session_id": key,
            "dto": {"runtime_session_id": key, "backend_key": "codex", "model": "test-model"},
            "events": [],
        }));
        let publication = serde_json::from_value(json!({
            "runtime": "dsh", "boot_id": "test-boot", "sessions": sessions,
        })).unwrap();
        ctx.runtimes.publish(&ctx, publication).unwrap();
        let mut snapshots = ctx.runtimes.shared_identities().as_ref().clone();
        let find = |key: &str| snapshots.iter().find(|row| row["dto"]["runtime_session_id"] == key)
            .unwrap()["local_id"].as_u64().unwrap();
        let main = find("session-main");
        let new = find("mobile-new");
        let legacy = find("mobile-legacy");
        let created = find("mobile-create");
        let dto = json!({
            "id": new, "runtime": "dsh", "runtime_session_id": "mobile-new",
            "agent": "Codex", "model": "test-model",
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        *ctx.listen_addr.lock() = Some(listener.local_addr().unwrap());
        let app = axum::Router::new().route("/api/v1/sessions", axum::routing::put(move |axum::Json(body): axum::Json<Value>| {
            let dto = if body["title"] == "Pending runtime" {
                json!({"runtime_session_id": "mobile-late", "runtime": "dsh"})
            } else {
                dto.clone()
            };
            async move { axum::Json(dto) }
        }));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let bot = bots::roster(&hub).unwrap().1.bots.remove(0);
        let result = exec_dispatch_task(&hub, Some(&bot), &json!({
            "preferred_node": node, "title": "Dispatch test", "queue_if_offline": false,
        })).await.unwrap_or_else(|error| panic!("dispatch failed: {} {}", error.0, error.1));
        assert_eq!(result["state"], "dispatched");
        assert_eq!(result["node_id"], node);
        let task = hub.ext.store.task(result["task_id"].as_str().unwrap()).unwrap().unwrap();
        assert_eq!(task.session_id, Some(new));
        assert_eq!(task.session_uuid.as_deref(), Some("mobile-new"));
        assert_eq!(task.payload["session_runtime"], "dsh");
        assert!(task.payload.get("session_node_id").is_none());

        for key in ["session-main", "mobile-create"] {
            hub.store.register(crate::messaging::model::RegisterRequest {
                session_id: key.into(), runtime: "dsh".into(),
                title: key.into(), owner_token: None,
            }).unwrap();
        }
        let create_task = tasks::upsert(&hub, tasks::Input {
            bot: Some(bot.id.clone()), title: Some("Create fixture".into()), ..Default::default()
        }).unwrap_or_else(|error| panic!("task setup failed: {} {}", error.0, error.1));
        let worker = {
            let ctx = ctx.clone();
            tokio::spawn(async move {
                let batch = ctx.runtimes.claim_wait("dsh", "test-boot", std::time::Duration::from_secs(5)).await.unwrap();
                let command = &batch["commands"][0];
                assert_eq!(command["kind"], "create_session");
                ctx.runtimes.settle("dsh", "test-boot", command["id"].as_str().unwrap(), json!({
                    "value": {"id": created, "runtime_session_id": "mobile-create", "runtime": "dsh", "agent": "Codex", "model": "test-model"}
                })).unwrap();
            })
        };
        let caller = super::super::session_tools::CallerCtx {
            session_id: "session-main".into(), runtime: "dsh".into(),
            runtime_id: Some(main), cwd: None, backend_key: Some("codex".into()),
            permission_mode: None,
        };
        let create = super::super::session_tools::exec_sessions_create(&hub, &ctx, &caller, Some(&bot), &json!({
            "title": "Create fixture", "task": "Check relation equivalence", "cwd": dir.path(),
            "runtime": "dsh", "task_id": create_task.id, "idempotency_key": "create-contract",
            "node_id": canonical,
        }), None).await.unwrap_or_else(|error| panic!("create failed: {} {}", error.0, error.1));
        worker.await.unwrap();
        assert_eq!(create["target"]["session_id"], "mobile-create");

        hub.ext.store.set_state("local_dispatch_links_version", &json!(1)).unwrap();
        let bad_key = format!("{canonical}:{legacy}");
        crate::messaging::session_tree::link(&hub.store, crate::messaging::session_tree::Link {
            child: &bad_key, child_id: None, child_node_id: Some(&canonical),
            parent: "session-main", parent_id: None, kind: "subtask", title: "Legacy dispatch",
            agent: None, model: None,
        });
        let before = hub.store.document(crate::messaging::session_tree::DOCUMENT).unwrap();
        let legacy_created = before["value"]["links"][&bad_key]["created"].clone();
        tasks::check(&hub, crate::now_ms());
        let migrated = hub.store.document(crate::messaging::session_tree::DOCUMENT).unwrap();
        let links = &migrated["value"]["links"];
        assert!(links.get(&bad_key).is_none());
        assert_eq!(links["mobile-new"]["agent"], "Codex");
        assert_eq!(links["mobile-new"]["model"], "test-model");
        assert_eq!(links["mobile-legacy"]["created"], legacy_created);
        for (key, id) in [("mobile-new", new), ("mobile-legacy", legacy), ("mobile-create", created)] {
            assert_eq!(links[key]["child_id"], id);
            assert!(links[key].get("child_node_id").is_none());
            assert_eq!(bots::roster(&hub).unwrap().1.adopted[key], "kit");
        }
        tasks::check(&hub, crate::now_ms());
        assert_eq!(hub.store.document(crate::messaging::session_tree::DOCUMENT).unwrap(), migrated);

        crate::messaging::project_ctx_sessions(&ctx, &mut snapshots);
        for id in [new, legacy, created] {
            let dto = &snapshots.iter().find(|row| row["local_id"] == id).unwrap()["dto"];
            assert_eq!(dto["parent_session_id"], main);
            assert_eq!(dto["child_kind"], "subtask");
            assert_eq!(dto["bot_id"], "kit");
            assert_eq!(dto["bot_kind"], "adopted");
        }

        use crate::messaging::session_lifecycle;

        let assignment = create["message_id"].as_str().unwrap();
        for message in hub.claim("mobile-create").unwrap() {
            hub.settle("mobile-create", &message.id, crate::messaging::model::Status::Accepted, None).unwrap();
        }
        assert!(session_lifecycle::mark_done_on_completion(&hub, "mobile-create", "Status: complete", Some(assignment)).unwrap());
        let completed = tasks::upsert(&hub, tasks::Input {
            id: Some(task.id.clone()), status: Some("done".into()), ..Default::default()
        }).unwrap_or_else(|error| panic!("completion failed: {} {}", error.0, error.1));
        assert_eq!(completed.status, "done");
        let states = hub.store.document(session_lifecycle::DOCUMENT).unwrap();
        for child in ["mobile-create", "mobile-new"] {
            let state = &states["value"]["sessions"][child];
            assert_eq!(state["execution"], "done");
            assert_eq!(state["visibility"], "visible");
            assert!(session_lifecycle::reactivate(&hub, child).unwrap());
            let reread = hub.store.document(session_lifecycle::DOCUMENT).unwrap();
            assert_eq!(reread["value"]["sessions"][child]["execution"], "active");
            assert_eq!(reread["value"]["sessions"][child]["visibility"], "visible");
        }

        let waiting = exec_dispatch_task(&hub, Some(&bot), &json!({
            "preferred_node": node, "title": "Pending runtime", "queue_if_offline": false,
        })).await.unwrap_or_else(|error| panic!("delayed dispatch failed: {} {}", error.0, error.1));
        server.abort();
        let waiting = hub.ext.store.task(waiting["task_id"].as_str().unwrap()).unwrap().unwrap();
        assert!(waiting.session_id.is_none());
        let publication = serde_json::from_value(json!({
            "runtime": "dsh", "boot_id": "test-boot",
            "sessions": [{"session_id": "mobile-late", "dto": {"runtime_session_id": "mobile-late"}, "events": []}],
        })).unwrap();
        let published = ctx.runtimes.publish(&ctx, publication).unwrap();
        let tree = hub.store.document(crate::messaging::session_tree::DOCUMENT).unwrap();
        assert_eq!(tree["value"]["links"]["mobile-late"]["child_id"], published["sessions"][0]["id"]);
        tasks::check(&hub, crate::now_ms());
        let filled = hub.ext.store.task(&waiting.id).unwrap().unwrap().session_id.unwrap();
        let tree = hub.store.document(crate::messaging::session_tree::DOCUMENT).unwrap();
        assert_eq!(tree["value"]["links"]["mobile-late"]["child_id"], filled);
        assert!(tree["value"]["links"]["mobile-late"]["child_node_id"].is_null());
        assert_eq!(bots::roster(&hub).unwrap().1.adopted["mobile-late"], "kit");
        assert_eq!(hub.ext.store.state("local_dispatch_links_version").unwrap(), Some(json!(2)));

        let roster_before = hub.store.document("bots").unwrap();
        let error = crate::messaging::session_tree::register_child_session(&hub, crate::messaging::session_tree::Link {
            child: "unowned-child", child_id: None, child_node_id: Some(node),
            parent: "session-main", parent_id: Some(main), kind: "subtask",
            title: "Invalid owner", agent: None, model: None,
        }, Some("missing-bot")).unwrap_err();
        assert!(error.to_string().contains("unknown bot"));
        assert_eq!(hub.store.document(crate::messaging::session_tree::DOCUMENT).unwrap(), tree);
        assert_eq!(hub.store.document("bots").unwrap(), roster_before);

    }

    #[test]
    fn workspace_resolution_handles_legacy_and_wrapped_shapes() {
        let wrapped = json!({"workspaces": [
            {"id": "ws-1", "name": "Kode", "cwd": "/srv/kode"},
            {"id": "ws-2", "name": "Docs", "cwd": "/srv/docs"}
        ]});
        assert_eq!(resolve_remote_cwd(&wrapped, "ws-1").as_deref(), Some("/srv/kode"));
        assert_eq!(resolve_remote_cwd(&wrapped, "Docs").as_deref(), Some("/srv/docs"));
        assert_eq!(resolve_remote_cwd(&wrapped, "/srv/docs").as_deref(), Some("/srv/docs"));
        assert_eq!(resolve_remote_cwd(&wrapped, "missing"), None);
        assert_eq!(resolve_remote_cwd(&json!([{"name": "A", "cwd": "/a"}]), "A").as_deref(), Some("/a"));
        assert_eq!(resolve_remote_cwd(&json!([{"name": "A", "cwd": "relative"}]), "A"), None);
    }

    #[test]
    fn created_session_ids_accept_numeric_and_string_hosts() {
        assert_eq!(session_id_from_created(&json!({"id": 42})).as_deref(), Some("42"));
        assert_eq!(session_id_from_created(&json!({"sessionId": "abc"})).as_deref(), Some("abc"));
        assert_eq!(session_id_from_created(&json!({})), None);
    }

    #[test]
    fn tool_definitions_are_additive_and_bot_scoped() {
        let names = |tools: Vec<Value>| -> Vec<String> {
            tools
                .iter()
                .filter_map(|t| t["name"].as_str().map(str::to_owned))
                .collect()
        };
        let plain = names(definitions(false));
        for expected in ["kode_node_inventory", "kode_node_workspaces", "kode_node_session_respond", "kode_node_session_control"] {
            assert!(plain.contains(&expected.to_owned()), "{expected}");
        }
        assert!(!plain.contains(&"kode_dispatch_task".to_owned()));
        let bot = names(definitions(true));
        assert!(bot.contains(&"kode_dispatch_task".to_owned()));
        assert!(bot.contains(&"kode_handoff".to_owned()));
        assert!(owns("kode_dispatch_task"));
        assert!(!owns("kode_sessions_create"));
    }

    #[test]
    fn constraints_and_dependencies_are_parsed_without_new_wire_types() {
        let args = json!({"preferred_node": "dev", "os": "macos", "max_load_1m": 1.5,
                          "requires_adb": true, "depends_on": ["task-a", "task-b"]});
        let constraints = parse_constraints(&args);
        assert_eq!(constraints.preferred_node.as_deref(), Some("dev"));
        assert_eq!(constraints.os.as_deref(), Some("macos"));
        assert_eq!(constraints.max_load_1m, Some(1.5));
        assert_eq!(constraints.requires_adb, Some(true));
        assert_eq!(depends_on(&args).unwrap().len(), 2);
    }
}

/// Bind a freshly created remote session back to the partner's task board.
///
/// Best-effort by design: the session already exists, so a board failure must
/// never make the caller retry creation (which would spawn a second session).
pub(super) fn bind_remote_task(
    hub: &Arc<Hub>,
    task_id: Option<&str>,
    runtime: &str,
    node_id: &str,
    transport: &str,
    created: &Value,
    trace_id: &str,
) -> Option<String> {
    let task_id = task_id?;
    let sid = session_id_from_created(created)?;
    let input = tasks::Input {
        id: Some(task_id.to_owned()),
        kind: Some("task".into()),
        session: Some(tasks::SessionRef {
            runtime: runtime.to_owned(),
            session_id: sid,
            node_id: Some(node_id.to_owned()),
            relation_registered: true,
            ..Default::default()
        }),
        payload: Some(json!({
            "session_node_id": node_id,
            "trace_id": trace_id,
            "dispatch": {
                "state": TaskDispatchState::Immediate.as_str(),
                "node_id": node_id,
                "transport": transport,
                "decision": {"node_id": node_id, "transport": transport, "reasons": ["kode_sessions_create"]},
            },
        })),
        trace_id: Some(trace_id.to_owned()),
        ..Default::default()
    };
    match tasks::upsert(hub, input) {
        Ok(record) => Some(record.id),
        Err(e) => {
            tracing::debug!(error = %e.1, task_id, "remote session board binding skipped");
            None
        }
    }
}

/// Dispatch point for the orchestration tools; `Ok(None)` means "not mine".
pub(super) async fn call(
    hub: &Arc<Hub>,
    bridge_ctx: &Arc<crate::Ctx>,
    caller: &CallerCtx,
    bot: Option<&bots::Bot>,
    name: &str,
    args: &Value,
) -> Result<Option<Value>> {
    if !owns(name) {
        return Ok(None);
    }
    if BOT_TOOLS.contains(&name) && bot.is_none() {
        return Err(forbidden(format!("{name} is only available in bot sessions")));
    }
    let h = Some(hub);
    let result = match name {
        "kode_node_inventory" => {
            let nodes = crate::node_directory::list_public_nodes(bridge_ctx, h).await;
            let wanted = args["node_id"].as_str().map(str::trim).filter(|s| !s.is_empty());
            let online: Vec<_> = nodes
                .into_iter()
                .filter(|n| n.online)
                .filter(|n| wanted.map_or(true, |w| w == n.node_id || w == n.display_name))
                .collect();
            let probes = online.iter().map(|node| async move {
                let (info, inventory) =
                    crate::node_directory::get_node_inventory(bridge_ctx, h, &node.node_id)
                        .await
                        .unwrap_or_else(|e| (node.clone(), json!({"degraded": true, "error": e})));
                json!({
                    "node_id": info.node_id,
                    "display_name": info.display_name,
                    "transport": info.preferred_transport,
                    "inventory": inventory,
                })
            });
            let items = futures_util::future::join_all(probes).await;
            json!({"nodes": items, "protocol": PROTOCOL_NAME, "count": items.len()})
        }
        "kode_node_workspaces" => {
            let node = required(args, "node_id")?;
            let (info, value) = crate::node_directory::list_node_workspaces(bridge_ctx, h, node)
                .await
                .map_err(gateway)?;
            json!({"node_id": info.node_id, "transport": info.preferred_transport, "workspaces": value})
        }
        "kode_node_session_respond" => {
            let node = required(args, "node_id")?;
            let sid = required(args, "session_id")?;
            let body = required(args, "body")?;
            let (info, value) = match required(args, "kind")? {
                "answer" => crate::node_directory::answer_node_session(bridge_ctx, h, node, sid, body).await,
                "plan_response" => crate::node_directory::plan_response_node_session(bridge_ctx, h, node, sid, body).await,
                other => return Err(bad(format!("unknown respond kind: {other}"))),
            }
            .map_err(gateway)?;
            json!({"node_id": info.node_id, "transport": info.preferred_transport, "result": value})
        }
        "kode_node_session_control" => {
            let node = required(args, "node_id")?;
            let sid = required(args, "session_id")?;
            let body = required(args, "body")?;
            if let GateOutcome::Ticket(ticket) = gate(hub, bot, node, "", name, None, args.clone())? {
                return Ok(Some(ticket));
            }
            let op = required(args, "op")?;
            if op == "mode" {
                let local = hub.is_local_node(Some(node)) || node == crate::cloud_sync::host_name();
                if local {
                    let raw = serde_json::from_str::<String>(body).unwrap_or_else(|_| body.to_owned());
                    let keys = super::session_tools::session_keys(hub, sid);
                    let keys = keys.iter().map(String::as_str).collect::<Vec<_>>();
                    super::session_tools::check_role_mode(hub, &keys, &raw)?;
                }
            }
            let (info, value) = match op {
                "mode" => crate::node_directory::set_node_session_mode(bridge_ctx, h, node, sid, body).await,
                "model" => crate::node_directory::set_node_session_model(bridge_ctx, h, node, sid, body).await,
                other => return Err(bad(format!("unknown control op: {other}"))),
            }
            .map_err(gateway)?;
            json!({"node_id": info.node_id, "transport": info.preferred_transport, "result": value})
        }
        "kode_dispatch_task" => exec_dispatch_task(hub, bot, args).await?,
        "kode_handoff" => exec_handoff(hub, caller, bot, args).await?,        _ => return Ok(None),
    };
    Ok(Some(result))
}

fn canonical_task_args(
    hub: &Hub, bot: Option<&bots::Bot>, args: &Value,
) -> Result<(Value, Option<String>)> {
    let task_id = args["task_id"].as_str().map(str::trim).filter(|id| !id.is_empty())
        .map(|id| tasks::resolve_owned_id(hub, id, bot.map(|bot| bot.id.as_str())))
        .transpose()?;
    let mut args = args.clone();
    if let Some(id) = &task_id {
        args["task_id"] = json!(id);
    }
    Ok((args, task_id))
}

async fn exec_dispatch_task(hub: &Arc<Hub>, bot: Option<&bots::Bot>, args: &Value) -> Result<Value> {
    let constraints = parse_constraints(args);
    let (args, task_id) = canonical_task_args(hub, bot, args)?;
    let trace_id = args["trace_id"]
        .as_str()
        .map(str::to_owned)
        .filter(|s| !s.is_empty())
        .or_else(|| task_id.as_ref().and_then(|id| hub.ext.store.task(id).ok().flatten()).and_then(|t| tasks::trace_id_for(&t)))
        .unwrap_or_else(tasks::new_trace_id);
    let node_hint = constraints.preferred_node.clone().unwrap_or_default();
    let effective_permission = match gate(
        hub,
        bot,
        &node_hint,
        constraints.workspace.as_deref().unwrap_or_default(),
        "kode_dispatch_task",
        args["permission_mode"].as_str(),
        args.clone(),
    )? {
        GateOutcome::Ticket(ticket) => return Ok(ticket),
        GateOutcome::Allow { effective_permission } => effective_permission,
    };
    let queue_if_offline = args["queue_if_offline"].as_bool().unwrap_or(true);
    let bot_id = bot.map(|bot| bot.id.as_str()).unwrap_or_default();
    let supplied_key = args["idempotency_key"].as_str().filter(|key| !key.is_empty());
    if supplied_key.is_some_and(|key| !crate::messaging::model::valid_id(key)) {
        return Err(Error(StatusCode::BAD_REQUEST, "Invalid dispatch idempotency_key".into()));
    }
    let fresh_id = || format!("task-{}", uuid::Uuid::new_v4().simple());
    let id = task_id.clone().unwrap_or_else(|| supplied_key.map(|key| {
        format!("task-dispatch-{}", store::digest(&format!("{bot_id}\n{key}")))
    }).unwrap_or_else(fresh_id));
    let key = format!("{}{}", kode_relay_protocol::DISPATCH_CREATE_KEY_PREFIX, store::digest(&format!("{}\n{id}\n{}", hub.node_id(), supplied_key.unwrap_or_default())));
    let mut brief = args["task"].as_str()
        .unwrap_or(args["title"].as_str().unwrap_or_default()).to_owned();
    // The PA account profile is authoritative. `pa_partner_dispatch` uses the
    // same brief so every dispatch path reads the same taste/DoD source.
    match super::pa_proxy::partner_brief(hub, args["task_type"].as_str(), bot_id, bot.map(|b| b.name.as_str()).unwrap_or_default()) {
        Ok(preferences) if preferences.is_empty() => {}
        Ok(preferences) => {
            brief.push_str("\n\nPA preferences and verification requirements\n");
            brief.push_str(&preferences);
        }
        Err(error) => tracing::warn!(?error, "could not load PA preferences"),
    }
    let request = json!({
        "title": args["title"].as_str().unwrap_or("Unified Dispatch"),
        "task": brief,
        "backend": constraints.backend,
        "workspace": constraints.workspace,
        "permission_mode": effective_permission.as_deref().or_else(|| args["permission_mode"].as_str()),
        "idempotency_key": key,
        "trace_id": trace_id,
    });
    {
        // Lookup and first save are one critical section. A concurrent retry
        // must see the same task, even when the caller supplied only a key.
        static INTENT_GATE: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
        let _guard = INTENT_GATE.lock();
        let existing = hub.ext.store.task(&id)?;
        if let Some(task) = &existing {
            if bot.is_some_and(|bot| bot.id != task.bot) {
                return Err(Error(StatusCode::FORBIDDEN, "Dispatch task belongs to another bot".into()));
            }
            let prior = &task.payload["dispatch"];
            if prior["intent"] == true && prior["request"]["idempotency_key"] != key {
                return Err(Error(StatusCode::CONFLICT, "Task already has a dispatch intent".into()));
            }
            if prior["receipt"].is_null() {
                if task.closed.is_some() {
                    return Err(Error(StatusCode::CONFLICT, "Closed tasks cannot be dispatched".into()));
                }
                if task.session_id.is_some() || task.session_uuid.is_some() {
                    return Err(Error(StatusCode::CONFLICT, "Task is already linked to a session".into()));
                }
            }
        }
        if existing.as_ref().is_none_or(|task| task.payload["dispatch"]["intent"] != true) {
            tasks::upsert(hub, tasks::Input {
                id: task_id.clone(),
                new_id: Some(id.clone()),
                bot: task_id.is_none().then(|| bot_id.to_owned()),
                kind: Some("task".into()),
                title: Some(args["title"].as_str().unwrap_or("统一派单").chars().take(200).collect()),
                detail: Some(args["task"].as_str().unwrap_or_default().chars().take(8000).collect()),
                dispatch: Some(json!({
                    "intent": true,
                    "state": TaskDispatchState::Queued.as_str(),
                    "node_id": node_hint,
                    "constraints": constraints,
                    "request": request,
                    "receipt": null,
                    "queue_if_offline": queue_if_offline,
                })),
                depends_on: depends_on(&args),
                trace_id: Some(trace_id.clone()),
                ..Default::default()
            })?;
        }
    }
    let dispatch_hub = hub.clone();
    let dispatch_id = id.clone();
    // Dropping the MCP invocation leaves the dispatch worker running.
    let outcome = tokio::spawn(async move { scheduler::run_intent(&dispatch_hub, &dispatch_id, false).await })
        .await.map_err(|error| gateway(error.to_string()))?
        .map_err(gateway)?;
    let state = outcome["state"].as_str().unwrap_or("queued");
    Ok(json!({
        "state": state,
        "task_id": id,
        "trace_id": outcome["trace_id"].as_str().unwrap_or(&trace_id),
        "node_id": outcome["node_id"],
        "transport": outcome["transport"],
        "session": outcome["session"],
        "decision": outcome["decision"],
        "next_retry_at": outcome["next_retry_at"],
        "reason": outcome["reason"],
        "protocol": PROTOCOL_NAME,
    }))
}

async fn exec_handoff(
    hub: &Arc<Hub>,
    caller: &CallerCtx,
    bot: Option<&bots::Bot>,
    args: &Value,
) -> Result<Value> {
    let (args, task_id) = canonical_task_args(hub, bot, args)?;
    let target_node = args["target_node_id"].as_str().unwrap_or_default();
    if let GateOutcome::Ticket(ticket) = gate(
        hub,
        bot,
        target_node,
        workspace_of(&args),
        "kode_handoff",
        None,
        args.clone(),
    )? {
        return Ok(ticket);
    }
    let trace_id = args["trace_id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(tasks::new_trace_id);
    let runtime = |key: &str| {
        let value = args[key].as_str().unwrap_or(&caller.runtime);
        match value {
            "tui" | "gui" => "gui",
            "view" | "dsh" => "dsh",
            other => other,
        }
    };
    let request = json!({
        "source_session_id": args["source_session_id"].as_str().unwrap_or(&caller.session_id),
        "source_runtime": runtime("source_runtime"),
        "target_runtime": runtime("target_runtime"),
        "profile_id": args["profile_id"].as_str().unwrap_or("default"),
        "request_id": args["request_id"].as_str().filter(|s| !s.is_empty()).map(str::to_owned).unwrap_or_else(|| format!("handoff-{}", uuid::Uuid::new_v4().simple())),
        "brief": args["brief"],
        "source_cwd": args["source_cwd"],
        "source_node_id": args["source_node_id"],
        "target_node_id": args["target_node_id"],
        "target_backend": args["target_backend"],
        "target_cwd": args["target_cwd"],
        "include_git_context": args["include_git_context"].as_bool(),
        "task_id": task_id,
        "trace_id": trace_id,
    });
    let parsed: handoff::Request = serde_json::from_value(request).map_err(|e| bad(e.to_string()))?;
    let result = handoff::execute_with_owner(hub.clone(), parsed, bot.map(|owner| owner.id.as_str())).await?;
    if let Some(task_id) = task_id.as_deref() {
        let patch = json!({
            "trace_id": trace_id,
            "session_node_id": result["node_id"],
            "dispatch": {"state": "dispatched", "transport": result["transport"]},
        });
        tasks::patch_payload(hub, task_id, patch).map_err(gateway)?;
    }
    Ok(json!({
        "handoff": result,
        "trace_id": trace_id,
        "protocol": PROTOCOL_NAME,
    }))
}

#[cfg(test)]
mod gate_security_tests {
    use super::*;
    use crate::messaging::Config;
    use kode_protocol::DevicePolicyRule;

    fn unwrap_gate(res: Result<GateOutcome>) -> GateOutcome {
        res.unwrap_or_else(|e| panic!("gate failed: {} {}", e.0, e.1))
    }

    fn test_hub_with_bot() -> (tempfile::TempDir, Arc<Hub>, Arc<crate::Ctx>, bots::Bot) {
        let root = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "gate-admin".into());
        let hub = Hub::open_with_agent_home(
            Config {
                node_id: "gate-test".into(),
                database: root.path().join("messages.sqlite"),
                peers: vec![],
            },
            &ctx,
            root.path().join("agent-home"),
        )
        .unwrap();
        hub.store
            .save_document(
                "bots",
                0,
                json!({
                    "bots": [{
                        "id": "kit",
                        "name": "Kit",
                        "backend_key": "claude",
                        "permission_ceiling": "bypassPermissions"
                    }]
                }),
            )
            .unwrap();
        let rule: DevicePolicyRule = serde_json::from_value(json!({
            "node_pattern": "prod-*",
            "workspace_pattern": "/srv/*",
            "permission_ceiling": "plan",
            "require_approval_ops": ["kode_handoff"],
            "step_up": "palmx"
        }))
        .unwrap();
        let mut bot_val = json!({
            "id": "kit",
            "name": "Kit",
            "backend_key": "claude",
            "permission_ceiling": "bypassPermissions"
        });
        bot_val["policies"] = serde_json::to_value(vec![rule]).unwrap();
        let bot: bots::Bot = serde_json::from_value(bot_val).unwrap();
        (root, hub, ctx, bot)
    }

    #[tokio::test]
    async fn gate_blocks_self_approval_and_enforces_scoped_one_time_ticket_replay() {
        let (_root, hub, _ctx, bot) = test_hub_with_bot();

        // Untrusted caller fields (`approved: true`, `op`) must never bypass the gate.
        let forged = json!({"approved": true, "op": "kode_handoff"});
        let ticket = match unwrap_gate(gate(
            &hub,
            Some(&bot),
            "prod-1",
            "/srv/app",
            "kode_handoff",
            Some("bypassPermissions"),
            forged,
        )) {
            GateOutcome::Ticket(v) => v,
            GateOutcome::Allow { .. } => panic!("forged caller args must not bypass approval gate"),
        };
        let approval_id = ticket["approval_id"].as_str().unwrap().to_owned();
        assert_eq!(ticket["permission_ceiling"], "plan");

        // Approve the persisted ticket on the server side.
        let mut saved = hub.ext.store.task(&approval_id).unwrap().unwrap();
        saved.payload["pending_action"]["approved"] = json!(true);
        hub.ext.store.save_task(&saved).unwrap();

        // Replaying the same ticket against a different node must still be rejected.
        assert!(matches!(
            unwrap_gate(gate(
                &hub,
                Some(&bot),
                "prod-2",
                "/srv/app",
                "kode_handoff",
                Some("bypassPermissions"),
                json!({"approval_id": approval_id}),
            )),
            GateOutcome::Ticket(_)
        ));

        // Exact (bot, op, node, workspace) succeeds once and still clamps permission to "plan".
        match unwrap_gate(gate(
            &hub,
            Some(&bot),
            "prod-1",
            "/srv/app",
            "kode_handoff",
            Some("bypassPermissions"),
            json!({"approval_id": approval_id}),
        )) {
            GateOutcome::Allow {
                effective_permission,
            } => assert_eq!(effective_permission.as_deref(), Some("plan")),
            GateOutcome::Ticket(_) => panic!("valid approved ticket should pass once"),
        }

        // Second replay of the same ticket must be rejected (one-time consumption).
        assert!(matches!(
            unwrap_gate(gate(
                &hub,
                Some(&bot),
                "prod-1",
                "/srv/app",
                "kode_handoff",
                Some("bypassPermissions"),
                json!({"approval_id": approval_id}),
            )),
            GateOutcome::Ticket(_)
        ));
    }
}
