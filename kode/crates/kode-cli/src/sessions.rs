use std::time::{Duration, Instant};

use anyhow::{bail, Result};
use clap::{Subcommand, ValueEnum};
use reqwest::Method;
use serde_json::{json, Value};

use crate::{print_json, Bridge};

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
pub enum RuntimeChoice {
    Auto,
    Dsh,
    Tui,
    Headless,
}

impl RuntimeChoice {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Dsh => "dsh",
            Self::Tui => "tui",
            Self::Headless => "headless",
        }
    }
}

#[derive(Subcommand, Debug)]
pub enum Sessions {
    /// List active sessions across GUI, DSH, and headless runtimes.
    List,
    /// Inspect one session by numeric ID, UUID, or DSH session ID.
    #[command(visible_aliases = ["info", "show"])]
    Get { id: String },
    /// Create a new session, placing it into DSH, TUI, or headless runtime.
    Create {
        backend: String,
        #[arg(long)]
        cwd: Option<String>,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        mode: Option<String>,
        #[arg(long, value_enum, default_value_t = RuntimeChoice::Auto)]
        runtime: RuntimeChoice,
        #[arg(long)]
        resume: Option<String>,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        prompt: Option<String>,
        /// Wait for the initial `--prompt` turn to finish and return its reply.
        #[arg(long)]
        wait: bool,
        #[arg(long, default_value_t = 600)]
        timeout_secs: u64,
    },
    /// Send a user message to a session (supports `--wait` for full turn completion).
    Send {
        id: String,
        text: String,
        #[arg(long)]
        wait: bool,
        #[arg(long, default_value_t = 600)]
        timeout_secs: u64,
    },
    /// Read conversation transcript messages for a session.
    #[command(visible_alias = "transcript")]
    Read {
        id: String,
        #[arg(long)]
        limit: Option<usize>,
    },
    /// Stream incremental session events as NDJSON until exit or Ctrl-C.
    Watch {
        id: String,
        #[arg(long, default_value_t = 0)]
        from: u64,
    },
    /// Interrupt the currently running turn in a session.
    #[command(visible_alias = "cancel")]
    Interrupt { id: String },
    /// Respond to a pending question or plan confirmation in a session.
    Answer {
        id: String,
        #[arg(long, default_value_t = 0)]
        choice: u32,
        #[arg(long)]
        text: Option<String>,
        #[arg(long)]
        submit: bool,
        #[arg(long)]
        request_id: Option<String>,
        #[arg(long, conflicts_with = "reject_plan")]
        accept_plan: bool,
        #[arg(long)]
        reject_plan: bool,
    },
    /// Switch permission mode for a session.
    Mode { id: String, mode: String },
    /// Switch model for a session.
    Model { id: String, model: String },
    /// Stop and close/archive a session.
    #[command(visible_alias = "delete")]
    Kill { id: String },
    /// Preview (default) or archive stale sessions using the shared lifecycle policy.
    Prune {
        /// Explicit read-only inventory; this is already the default.
        #[arg(long, conflicts_with = "apply")]
        dry_run: bool,
        /// Write the plan. Archives only; purging needs --purge as well.
        #[arg(long)]
        apply: bool,
        /// Remove records past the retention period (requires --apply).
        #[arg(long, requires = "apply")]
        purge: bool,
        /// Also release idle agent processes via the runtime command path.
        #[arg(long)]
        release: bool,
        /// Also clean merged worktrees through the existing cleanup API.
        #[arg(long)]
        cleanup_worktrees: bool,
        /// Print the raw JSON response in addition to the summary.
        #[arg(long)]
        json: bool,
    },
}

pub fn encode_id(id: &str) -> String {
    url::form_urlencoded::byte_serialize(id.trim().as_bytes())
        .collect::<String>()
        .replace('+', "%20")
}

const LIFECYCLE_PATH: &str = "/api/v1/messaging/session-lifecycle";

/// Dry-run inventory printed before any write: counts by category plus a
/// bounded sample of the exact sessions that would be touched.
fn print_prune_summary(preview: &Value) -> Result<()> {
    let plan = preview["plan"].clone();
    let counts = plan["counts"].as_object();
    let tree = preview["tree"].as_object().or_else(|| plan["tree"].as_object());
    println!("会话生命周期 dry-run 清单");
    println!("  会话总数: {}", tree.and_then(|t| t["total"].as_u64()).unwrap_or(0));
    println!("  在线/最近根会话: {}", tree.and_then(|t| t["roots"].as_array()).map(Vec::len).unwrap_or(0));
    println!("  折叠的子会话: {}", tree.and_then(|t| t["folded_children"].as_u64()).unwrap_or(0));
    println!("  已归档(单独一栏): {}", tree.and_then(|t| t["archived"].as_array()).map(Vec::len).unwrap_or(0));
    println!("  分类 / 数量:");
    if let Some(counts) = counts {
        for (category, count) in counts {
            println!("    {category}: {count}");
        }
    }
    if counts.map(|c| c.is_empty()).unwrap_or(true) {
        println!("    (无需处理)");
    }
    if let Some(actions) = plan["actions"].as_array() {
        for action in actions.iter().take(20) {
            println!("    [{}] {} ({})", action["kind"].as_str().unwrap_or("?"), action["session_id"].as_str().unwrap_or("?"), action["category"].as_str().unwrap_or("?"));
        }
        if actions.len() > 20 {
            println!("    ... 另有 {} 条", actions.len() - 20);
        }
    }
    println!("  默认只归档不删除；purge 需 --apply --purge；远端节点用 --node <id>。");
    Ok(())
}

pub async fn run(bridge: &Bridge, command: Sessions) -> Result<()> {
    match command {
        Sessions::Prune { dry_run: _, apply, purge, release, cleanup_worktrees, json } => {
            let node = bridge.node.clone();
            let query = node
                .as_deref()
                .map(|n| format!("?node={}", encode_id(n)))
                .unwrap_or_default();
            // A dry-run inventory is always printed first, including before an apply.
            let preview = bridge
                .request(Method::GET, &format!("{LIFECYCLE_PATH}{query}"), None)
                .await?;
            print_prune_summary(&preview)?;
            if json {
                print_json(preview.clone())?;
            }
            if !apply {
                return Ok(());
            }
            let body = serde_json::json!({
                "apply": true,
                "purge": purge,
                "release": release,
                "cleanup_worktrees": cleanup_worktrees,
                "node": node,
            });
            let result = bridge.request(Method::POST, LIFECYCLE_PATH, Some(body)).await?;
            if json {
                print_json(result.clone())?;
            } else {
                println!("执行完成: mode={} written={}", result["mode"].as_str().unwrap_or("?"), result["written"]);
            }
            Ok(())
        }
        Sessions::List => print_json(
            bridge
                .request(Method::GET, &bridge.sessions_base(), None)
                .await?,
        ),
        Sessions::Get { id } => {
            let encoded = encode_id(&id);
            print_json(
                bridge
                    .request(
                        Method::GET,
                        &format!("{}/{encoded}", bridge.sessions_base()),
                        None,
                    )
                    .await?,
            )
        }
        Sessions::Create {
            backend,
            cwd,
            model,
            mode,
            runtime,
            resume,
            title,
            prompt,
            wait,
            timeout_secs,
        } => {
            let mut body = json!({
                "backend_key": backend,
                "runtime": runtime.as_str(),
            });
            if let Some(cwd) = cwd {
                body["cwd"] = json!(cwd);
            }
            if let Some(model) = model {
                body["model"] = json!(model);
            }
            if let Some(mode) = mode {
                body["permission_mode"] = json!(mode);
            }
            if let Some(resume) = resume {
                body["resume_session_uuid"] = json!(resume);
            }
            if let Some(title) = title {
                body["title"] = json!(title);
            }
            let has_prompt = prompt.as_deref().is_some_and(|p| !p.trim().is_empty());
            if let Some(prompt) = prompt {
                body["prompt"] = json!(prompt);
            }
            let created = bridge
                .request(Method::POST, &bridge.sessions_base(), Some(body))
                .await?;
            if wait && has_prompt {
                let target = session_handle_from_dto(&created)?;
                let turn =
                    wait_for_turn(bridge, &target, 0, Duration::from_secs(timeout_secs)).await?;
                print_json(json!({
                    "session": created,
                    "turn": turn,
                }))
            } else {
                print_json(created)
            }
        }
        Sessions::Send {
            id,
            text,
            wait,
            timeout_secs,
        } => {
            let encoded = encode_id(&id);
            let initial_cursor = if wait {
                current_history_cursor(bridge, &encoded).await?
            } else {
                0
            };
            let res = bridge
                .request(
                    Method::POST,
                    &format!("{}/{encoded}/input", bridge.sessions_base()),
                    Some(json!({ "text": text })),
                )
                .await?;
            if wait {
                let turn = wait_for_turn(
                    bridge,
                    &id,
                    initial_cursor,
                    Duration::from_secs(timeout_secs),
                )
                .await?;
                print_json(turn)
            } else {
                print_json(res)
            }
        }
        Sessions::Read { id, limit } => {
            let encoded = encode_id(&id);
            let mut transcript = bridge
                .request(
                    Method::GET,
                    &format!("{}/{encoded}/transcript", bridge.sessions_base()),
                    None,
                )
                .await?;
            if let (Some(limit), Some(messages)) = (limit, transcript["messages"].as_array_mut()) {
                if messages.len() > limit {
                    let drop_count = messages.len() - limit;
                    messages.drain(..drop_count);
                }
            }
            print_json(transcript)
        }
        Sessions::Watch { id, mut from } => {
            let encoded = encode_id(&id);
            let ctrl_c = tokio::signal::ctrl_c();
            tokio::pin!(ctrl_c);
            loop {
                let history = bridge
                    .request(
                        Method::GET,
                        &format!(
                            "{}/{encoded}/history?from={from}&limit=200",
                            bridge.sessions_base()
                        ),
                        None,
                    )
                    .await?;
                let mut saw_exit = false;
                if let Some(events) = history["events"].as_array() {
                    for ev in events {
                        println!("{}", serde_json::to_string(ev)?);
                        if ev["type"] == "session.exited" {
                            saw_exit = true;
                        }
                    }
                }
                if let Some(next) = history["next_from"].as_u64() {
                    from = next.max(from);
                }
                if saw_exit {
                    return Ok(());
                }
                tokio::select! {
                    _ = &mut ctrl_c => return Ok(()),
                    _ = tokio::time::sleep(Duration::from_millis(300)) => {}
                }
            }
        }
        Sessions::Interrupt { id } => {
            let encoded = encode_id(&id);
            print_json(
                bridge
                    .request(
                        Method::POST,
                        &format!("{}/{encoded}/interrupt", bridge.sessions_base()),
                        Some(json!({})),
                    )
                    .await?,
            )
        }
        Sessions::Answer {
            id,
            choice,
            text,
            submit,
            request_id,
            accept_plan,
            reject_plan,
        } => {
            let encoded = encode_id(&id);
            if accept_plan || reject_plan {
                let mut body = json!({ "accept": accept_plan });
                if let Some(pid) = request_id {
                    body["plan_id"] = json!(pid);
                }
                return print_json(
                    bridge
                        .request(
                            Method::POST,
                            &format!("{}/{encoded}/plan_response", bridge.sessions_base()),
                            Some(body),
                        )
                        .await?,
                );
            }
            let mut body = json!({
                "choice_index": choice,
                "submit": submit,
            });
            if let Some(free_text) = text {
                body["free_text"] = json!(free_text);
            }
            if let Some(rid) = request_id {
                body["request_id"] = json!(rid.clone());
                body["question_id"] = json!(rid);
            }
            print_json(
                bridge
                    .request(
                        Method::POST,
                        &format!("{}/{encoded}/answer", bridge.sessions_base()),
                        Some(body),
                    )
                    .await?,
            )
        }
        Sessions::Mode { id, mode } => {
            let encoded = encode_id(&id);
            print_json(
                bridge
                    .request(
                        Method::POST,
                        &format!("{}/{encoded}/mode", bridge.sessions_base()),
                        Some(json!({ "mode": mode })),
                    )
                    .await?,
            )
        }
        Sessions::Model { id, model } => {
            let encoded = encode_id(&id);
            print_json(
                bridge
                    .request(
                        Method::POST,
                        &format!("{}/{encoded}/model", bridge.sessions_base()),
                        Some(json!({ "model": model })),
                    )
                    .await?,
            )
        }
        Sessions::Kill { id } => {
            let encoded = encode_id(&id);
            print_json(
                bridge
                    .request(
                        Method::DELETE,
                        &format!("{}/{encoded}", bridge.sessions_base()),
                        None,
                    )
                    .await?,
            )
        }
    }
}

fn session_handle_from_dto(dto: &Value) -> Result<String> {
    if let Some(uuid) = dto["session_uuid"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| dto["native_thread_id"].as_str().filter(|s| !s.is_empty()))
    {
        return Ok(uuid.to_owned());
    }
    if let Some(id) = dto["id"].as_u64() {
        return Ok(id.to_string());
    }
    if let Some(rsid) = dto["runtime_session_id"].as_str().filter(|s| !s.is_empty()) {
        return Ok(rsid.to_owned());
    }
    bail!("created session did not include an identifier")
}

async fn current_history_cursor(bridge: &Bridge, encoded_id: &str) -> Result<u64> {
    let mut cursor = 0;
    loop {
        let history = bridge
            .request(
                Method::GET,
                &format!(
                    "{}/{encoded_id}/history?from={cursor}&limit=1000",
                    bridge.sessions_base()
                ),
                None,
            )
            .await?;
        let events = history["events"]
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("missing history events"))?;
        let next = history["next_from"]
            .as_u64()
            .ok_or_else(|| anyhow::anyhow!("missing history cursor"))?;
        if events.is_empty() {
            return Ok(cursor.max(next));
        }
        if next <= cursor {
            bail!("history cursor did not advance");
        }
        cursor = next;
    }
}

async fn wait_for_turn(
    bridge: &Bridge,
    raw_id: &str,
    mut cursor: u64,
    timeout: Duration,
) -> Result<Value> {
    let encoded = encode_id(raw_id);
    let started = Instant::now();
    let mut saw_activity = false;
    let mut saw_turn_end = false;
    let mut turn_error: Option<String> = None;
    let mut last_agent_reply: Option<String> = None;
    let mut pending_interaction: Option<Value> = None;

    while started.elapsed() < timeout {
        let history = bridge
            .request(
                Method::GET,
                &format!(
                    "{}/{encoded}/history?from={cursor}&limit=200",
                    bridge.sessions_base()
                ),
                None,
            )
            .await?;

        if let Some(events) = history["events"].as_array() {
            for ev in events {
                let kind = ev["type"].as_str().unwrap_or_default();
                let payload = &ev["payload"];
                match kind {
                    "message" => {
                        let role = payload["role"].as_str().unwrap_or("agent");
                        if role != "user" {
                            if let Some(text) = payload["text"].as_str().filter(|s| !s.is_empty()) {
                                saw_activity = true;
                                last_agent_reply = Some(text.to_owned());
                            }
                        } else {
                            saw_activity = true;
                        }
                    }
                    "tool_use" => {
                        saw_activity = true;
                        let tool = payload["tool"]
                            .as_str()
                            .or_else(|| payload["name"].as_str())
                            .unwrap_or("tool");
                        let summary = payload["summary"].as_str().unwrap_or("");
                        eprintln!("[tool] {tool} {summary}");
                    }
                    "ask_user_question" => {
                        saw_activity = true;
                        pending_interaction = Some(json!({
                            "kind": "ask_user_question",
                            "payload": payload,
                        }));
                    }
                    "plan_proposed" => {
                        saw_activity = true;
                        pending_interaction = Some(json!({
                            "kind": "plan_proposed",
                            "payload": payload,
                        }));
                    }
                    "session.attention_cleared" | "interaction.resolved" => {
                        pending_interaction = None;
                    }
                    "session.turn_finished" => {
                        saw_activity = true;
                        saw_turn_end = true;
                        if payload["status"] == "failed" {
                            turn_error = Some(
                                payload["summary"]
                                    .as_str()
                                    .unwrap_or("Agent turn failed")
                                    .to_owned(),
                            );
                        }
                    }
                    "session.status" => {
                        if matches!(payload["status"].as_str(), Some("busy" | "working")) {
                            saw_activity = true;
                        }
                    }
                    _ => {}
                }
            }
        }
        if let Some(next) = history["next_from"].as_u64() {
            let advanced = next > cursor;
            cursor = next.max(cursor);
            if advanced
                && history["events"]
                    .as_array()
                    .is_some_and(|events| events.len() >= 200)
            {
                continue;
            }
        }

        if let Some(interaction) = pending_interaction.take() {
            let snap = bridge
                .request(
                    Method::GET,
                    &format!("{}/{encoded}", bridge.sessions_base()),
                    None,
                )
                .await
                .unwrap_or(Value::Null);
            return Ok(json!({
                "ok": true,
                "status": "awaiting_interaction",
                "session_id": snap["id"],
                "session_uuid": snap["session_uuid"].as_str().or_else(|| snap["native_thread_id"].as_str()),
                "runtime": snap["runtime"],
                "reply": last_agent_reply,
                "pending_interaction": interaction,
            }));
        }

        let snap = bridge
            .request(
                Method::GET,
                &format!("{}/{encoded}", bridge.sessions_base()),
                None,
            )
            .await?;
        let status = snap["status"].as_str().unwrap_or("idle");
        if matches!(status, "busy" | "working") {
            saw_activity = true;
        }
        let settled = status == "exited"
            || saw_turn_end
            || (status == "idle"
                && (saw_activity || started.elapsed() >= Duration::from_secs(3))
                && last_agent_reply.is_some());

        if settled {
            if let Some(error) = turn_error {
                bail!("session '{raw_id}' turn failed: {error}");
            }
            return Ok(json!({
                "ok": true,
                "status": status,
                "session_id": snap["id"],
                "session_uuid": snap["session_uuid"].as_str().or_else(|| snap["native_thread_id"].as_str()),
                "runtime": snap["runtime"],
                "reply": last_agent_reply,
            }));
        }

        tokio::time::sleep(Duration::from_millis(250)).await;
    }

    bail!(
        "timed out after {}s waiting for session '{raw_id}' turn to settle",
        timeout.as_secs()
    )
}

#[cfg(test)]
mod wait_tests {
    use super::*;
    use axum::{extract::Query, routing::get, Json, Router};
    use std::collections::HashMap;

    #[tokio::test]
    async fn node_target_routes_list_and_input() {
        let app = Router::new()
            .route(
                "/api/v1/nodes/dev-box/sessions",
                get(|| async { Json(json!([])) }),
            )
            .route(
                "/api/v1/nodes/dev-box/sessions/7/input",
                axum::routing::post(|Json(b): Json<Value>| async move {
                    assert_eq!(b["text"], "hi");
                    Json(json!({}))
                }),
            );
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let bridge = Bridge {
            node: Some("dev-box".into()),
            _ssh_tunnel: None,
            client: reqwest::Client::builder().no_proxy().build().unwrap(),
            host: format!("http://{}", listener.local_addr().unwrap()),
            token: Some("test".into()),
        };
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        run(&bridge, Sessions::List).await.unwrap();
        run(
            &bridge,
            Sessions::Send {
                id: "7".into(),
                text: "hi".into(),
                wait: false,
                timeout_secs: 5,
            },
        )
        .await
        .unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn baseline_pages_to_end_and_empty_turn_does_not_replay_old_reply() {
        let app = Router::new()
            .route("/api/v1/sessions/test/history", get(|Query(q): Query<HashMap<String, u64>>| async move {
                let from = q["from"];
                let limit = q["limit"];
                let events: Vec<Value> = if limit == 1000 {
                    (from.max(1)..=1250).take(1000).map(|ts| json!({"ts":ts,"type":"message","payload":{"role":"agent","text":"old"}})).collect()
                } else {
                    assert_eq!(from, 1251);
                    vec![json!({"ts":1251,"type":"tool_use","payload":{"name":"read"}}),
                         json!({"ts":1252,"type":"session.turn_finished","payload":{"status":"completed"}})]
                };
                let next = events.last().map(|e| e["ts"].as_u64().unwrap() + 1).unwrap_or(from);
                Json(json!({"events":events,"next_from":next}))
            }))
            .route("/api/v1/sessions/test", get(|| async { Json(json!({"status":"idle","id":1})) }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let bridge = Bridge {
            node: None,
            _ssh_tunnel: None,
            client: reqwest::Client::new(),
            host: format!("http://{}", listener.local_addr().unwrap()),
            token: Some("test-token".into()),
        };
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let cursor = current_history_cursor(&bridge, "test").await.unwrap();
        assert_eq!(cursor, 1251);
        let result = wait_for_turn(&bridge, "test", cursor, Duration::from_secs(2))
            .await
            .unwrap();
        assert!(result["reply"].is_null());
        assert!(current_history_cursor(&bridge, "missing").await.is_err());
        server.abort();
    }
}
