//! Hook Relay — Unix Domain Socket 监听,接收 codebuddy/claude hook 的 JSON 事件并转发到 BridgeBus。
//!
//! ## 设计
//!
//! 1. kode GUI 启动时创建实例独占的 UDS
//! 2. kode spawn 子进程时在 env 里注入该实例的 `KODE_HOOK_SOCK`
//! 3. settings.json 里的 hook command 引用 `$KODE_HOOK_SOCK`(纯静态模板,永不需要因 PID 变化重写)
//! 4. relay 解析 hook JSON,提取 `session_id` 和 `hook_event_name`,emit 到 BridgeBus
//!
//! ## 为什么用固定路径而非含 PID 的路径
//!
//! 旧设计(v0.1)把 `/tmp/kode-hook-<pid>.sock` 写死进全局 `~/.codebuddy/settings.json`,
//! kode 重启后 PID 变 → 路径漂移 → 老 codebuddy 会话的 hook 往死 socket 发,靠 `exit 0`
//! 静默兜底导致功能失效但不报错。固定路径消除漂移;启动时抢占式 bind 保证单实例。
//!
//! ## 处理的 Hook 事件
//!
//! | hook_event_name | 条件 | BridgeBus 事件 | 用途 |
//! |----------------|------|---------------|------|
//! | `Notification` | `notification_type: "permission_prompt"` | `ask_user_question_hint` | 即时点亮 attention |
//! | `PermissionRequest` | — | `ask_user_question_hint` | Codex 权限请求点亮 attention |
//! | `UserPromptSubmit` | — | `session.attention_cleared` + `TurnHold(true)` | 用户回车后即时清除 attention,并锁 busy |
//! | `PreToolUse` | `permission_mode` | `session.mode_changed` + `TurnHold(true)` | 工具开始,保持 running |
//! | `ConfigChange` | `model` 非空 | `CoreEvent::JsonlMeta` | 同步 CodeBuddy 当前 model |
//! | `PostToolUse` / `SubagentStop` / `SessionEnd` | — | `session.attention_cleared` | Codex 本轮结束后清除 stale attention |
//! | `Stop` / `stop` | — | `session.turn_finished` + `session.attention_cleared` + `TurnHold(false)` | 本轮真正结束 |
//! | `afterAgentResponse` / `stop`(Cursor) | token 字段 | `CoreEvent::JsonlMeta` | Cursor CLI 单轮 token;stop 在 CLI 更可靠,generation_id 去重 |
//! | 任意事件(opencode 插件) | `opencode_session_uuid` | `opencode_tail::bind` | 把 tab 精确绑定到 opencode 会话 |
//!
//! ## 安全
//!
//! - socket 权限 `0o600`,仅同用户可连接
//! - relay 只解析已知字段,忽略未知 JSON 字段
//! - socket 文件在 kode 退出时自动清理(Drop impl)

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use crate::{BridgeBus, EventEnvelope};
use kode_core::CoreEvent;
use tokio::io::{AsyncBufReadExt, BufReader};
#[cfg(windows)]
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
#[cfg(unix)]
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::mpsc;

/// Hook Relay 服务,持有 Unix Domain Socket 监听器。
#[cfg(unix)]
pub struct HookRelay {
    /// socket 文件路径
    socket_path: PathBuf,
    /// Unix Domain Socket 监听器
    listener: UnixListener,
}

#[cfg(unix)]
impl HookRelay {
    /// Create an instance-owned socket without disturbing any other host.
    pub async fn new() -> Result<Self, String> {
        // Numeric tab IDs are local to one host. A shared socket lets another
        // host's hooks address our tabs after a restart or concurrent launch.
        // Use a short path (macOS UDS paths are limited to 104 bytes).
        let socket_path = PathBuf::from(format!(
            "/tmp/kode-hook-{}.sock",
            uuid::Uuid::new_v4().simple()
        ));

        let listener = UnixListener::bind(&socket_path)
            .map_err(|e| format!("bind UDS {} failed: {e}", socket_path.display()))?;

        // 设置权限为仅 owner 可读写
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Ok(meta) = std::fs::metadata(&socket_path) {
                let mut perms = meta.permissions();
                perms.set_mode(0o600);
                let _ = std::fs::set_permissions(&socket_path, perms);
            }
        }

        tracing::info!(
            socket = %socket_path.display(),
            "HookRelay listening"
        );

        Ok(Self {
            socket_path,
            listener,
        })
    }

    /// 返回 socket 文件路径,供 hook command 使用。
    pub fn socket_path(&self) -> &Path {
        &self.socket_path
    }

    /// 运行 relay 主循环:接受连接,逐行解析 JSON,emit 到 BridgeBus。
    ///
    /// 这是阻塞的 async 函数,应在 spawn 中运行。
    pub async fn run(self, bus: Arc<BridgeBus>, core_tx: mpsc::UnboundedSender<CoreEvent>) {
        loop {
            match self.listener.accept().await {
                Ok((stream, addr)) => {
                    if let Some(peer_creds) = peer_cred(&stream) {
                        tracing::debug!(?addr, ?peer_creds, "HookRelay accepted connection");
                    }
                    let bus = Arc::clone(&bus);
                    let core_tx = core_tx.clone();
                    tokio::spawn(async move {
                        if let Err(e) = handle_connection(stream, bus, core_tx).await {
                            tracing::warn!(?addr, error = %e, "HookRelay connection error");
                        }
                    });
                }
                Err(e) => {
                    tracing::error!(error = %e, "HookRelay accept error");
                }
            }
        }
    }
}

#[cfg(unix)]
impl Drop for HookRelay {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.socket_path);
        tracing::info!(
            socket = %self.socket_path.display(),
            "HookRelay socket cleaned up"
        );
    }
}

#[cfg(unix)]
/// 处理单个 UDS 连接:逐行读 JSON,解析并 emit。
async fn handle_connection(
    stream: UnixStream,
    bus: Arc<BridgeBus>,
    core_tx: mpsc::UnboundedSender<CoreEvent>,
) -> Result<(), String> {
    let reader = BufReader::new(stream);
    let mut lines = reader.lines();

    while let Ok(Some(line)) = lines.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        process_hook_json_with_core_tx(trimmed, &bus, &core_tx);
    }

    Ok(())
}

/// Windows hooks connect through a per-process named pipe. The path is passed
/// to hook children through the same `KODE_HOOK_SOCK` environment variable used
/// by Unix UDS hooks.
#[cfg(windows)]
pub struct HookRelay {
    pipe_path: PathBuf,
    server: NamedPipeServer,
}

#[cfg(windows)]
impl HookRelay {
    pub async fn new() -> Result<Self, String> {
        let pipe_path = PathBuf::from(format!(
            r"\\.\pipe\kode-hook-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let server = ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .create(&pipe_path)
            .map_err(|error| {
                format!("create named pipe {} failed: {error}", pipe_path.display())
            })?;
        tracing::info!(pipe = %pipe_path.display(), "HookRelay listening");
        Ok(Self { pipe_path, server })
    }

    pub fn socket_path(&self) -> &Path {
        &self.pipe_path
    }

    pub async fn run(mut self, bus: Arc<BridgeBus>, core_tx: mpsc::UnboundedSender<CoreEvent>) {
        loop {
            if let Err(error) = self.server.connect().await {
                tracing::warn!(%error, "HookRelay named-pipe connect failed");
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                continue;
            }

            let connected = self.server;
            self.server = match ServerOptions::new()
                .reject_remote_clients(true)
                .create(&self.pipe_path)
            {
                Ok(server) => server,
                Err(error) => {
                    tracing::error!(
                        pipe = %self.pipe_path.display(),
                        %error,
                        "HookRelay could not create the next named-pipe instance"
                    );
                    return;
                }
            };

            let bus = Arc::clone(&bus);
            let core_tx = core_tx.clone();
            tokio::spawn(async move {
                if let Err(error) = handle_pipe_connection(connected, bus, core_tx).await {
                    tracing::warn!(%error, "HookRelay named-pipe connection error");
                }
            });
        }
    }
}

#[cfg(windows)]
async fn handle_pipe_connection(
    stream: NamedPipeServer,
    bus: Arc<BridgeBus>,
    core_tx: mpsc::UnboundedSender<CoreEvent>,
) -> Result<(), String> {
    let reader = BufReader::new(stream);
    let mut lines = reader.lines();

    while let Ok(Some(line)) = lines.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        process_hook_json_with_core_tx(trimmed, &bus, &core_tx);
    }

    Ok(())
}

/// 解析一行 hook JSON 并 emit 对应的 BridgeBus 事件。
#[cfg(test)]
fn process_hook_json(json_str: &str, bus: &BridgeBus) {
    process_hook_json_inner(json_str, bus, None);
}

fn process_hook_json_with_core_tx(
    json_str: &str,
    bus: &BridgeBus,
    core_tx: &mpsc::UnboundedSender<CoreEvent>,
) {
    process_hook_json_inner(json_str, bus, Some(core_tx));
}

fn process_hook_json_inner(
    json_str: &str,
    bus: &BridgeBus,
    core_tx: Option<&mpsc::UnboundedSender<CoreEvent>>,
) {
    let doc: serde_json::Value = match serde_json::from_str(json_str) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!(json = %json_str, error = %e, "HookRelay invalid JSON");
            return;
        }
    };

    // 调试用:打印每条收到的 raw hook payload。开 `kode_hook_probe=debug` 可看原文
    // (用于核对 codebuddy 实际发的字段:session_id / transcript_path / source 等)。
    tracing::debug!(
        target: "kode_hook_probe",
        event = %doc.get("hook_event_name").and_then(|v| v.as_str()).unwrap_or("?"),
        raw = %json_str,
        "HookRelay RAW payload"
    );

    let session_id = resolve_hook_session_id(&doc);

    if session_id == 0 {
        tracing::debug!(?doc, "HookRelay skipping event with no session_id");
        return;
    }

    let event_name = doc
        .get("hook_event_name")
        .and_then(|v| v.as_str())
        .unwrap_or("");

    // opencode 插件每条用户消息都带上当前会话 id;tab 的 SQLite tail 以它为准。
    if let Some(sid) = doc
        .get("opencode_session_uuid")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    {
        kode_core::session::opencode_tail::bind(session_id, sid);
    }

    match event_name {
        "Notification" => {
            let notification_type = doc
                .get("notification_type")
                .and_then(|v| v.as_str())
                .unwrap_or("");

            match notification_type {
                "permission_prompt" => {
                    let message = doc.get("message").and_then(|v| v.as_str()).unwrap_or("");

                    tracing::info!(
                        %session_id,
                        %message,
                        "HookRelay: permission_prompt → attention"
                    );

                    bus.emit(EventEnvelope::new(
                        session_id,
                        "ask_user_question_hint",
                        serde_json::json!({
                            "session_id": session_id,
                            "message": message,
                        }),
                    ));
                }
                "idle_prompt" => {
                    // idle prompt 暂不处理,将来可用于长时间无操作的提醒
                    tracing::debug!(%session_id, "HookRelay: idle_prompt (ignored)");
                }
                other => {
                    tracing::debug!(%session_id, notification_type = other, "HookRelay: unhandled notification_type");
                }
            }
        }
        "UserPromptSubmit" => {
            tracing::info!(%session_id, "HookRelay: UserPromptSubmit → attention_cleared");

            if let Some(tx) = core_tx {
                let _ = tx.send(CoreEvent::TurnHold {
                    id: session_id,
                    active: true,
                });
            }

            bus.emit(EventEnvelope::new(
                session_id,
                "session.attention_cleared",
                serde_json::json!({ "reason": "hook_user_submitted" }),
            ));
        }
        "PermissionRequest" => {
            let tool_name = doc.get("tool_name").and_then(|v| v.as_str()).unwrap_or("");
            let description = doc
                .get("tool_input")
                .and_then(|v| v.get("description"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let message = if description.is_empty() {
                format!("Codex requests permission for {tool_name}")
            } else {
                description.to_string()
            };

            tracing::info!(%session_id, %tool_name, "HookRelay: PermissionRequest → attention");

            bus.emit(EventEnvelope::new(
                session_id,
                "ask_user_question_hint",
                serde_json::json!({
                    "session_id": session_id,
                    "message": message,
                }),
            ));
        }
        "PreToolUse" => {
            let permission_mode = doc
                .get("permission_mode")
                .and_then(|v| v.as_str())
                .unwrap_or("default");

            tracing::debug!(%session_id, %permission_mode, "HookRelay: PreToolUse → mode_changed");

            if let Some(tx) = core_tx {
                let _ = tx.send(CoreEvent::TurnHold {
                    id: session_id,
                    active: true,
                });
            }

            bus.emit(EventEnvelope::new(
                session_id,
                "session.mode_changed",
                serde_json::json!({ "mode": permission_mode }),
            ));
        }
        "ConfigChange" => {
            let model = doc
                .get("model")
                .and_then(|v| v.as_str())
                .map(kode_core::model_alias::sanitize_model_name)
                .filter(|model| !model.is_empty());
            let (Some(model), Some(core_tx)) = (model, core_tx) else {
                return;
            };
            let _ = core_tx.send(CoreEvent::JsonlMeta {
                id: session_id,
                model: Some(model),
                native_title: false,
                title: None,
                session_uuid: None,
                tokens_reset: false,
                tokens: None,
                input_tokens: None,
                output_tokens: None,
                cached_tokens: None,
                cost_usd: None,
                context_pct: None,
            });
        }
        "SessionStart" | "sessionStart" => {
            // codebuddy/claude/codex 在会话创建或恢复时发 SessionStart。
            // hook bridge 已把 session_id 改写成 kode tab id,并保留真实 backend uuid
            // 与 transcript_path。用 transcript_path 权威地把 tab 绑定到真实 jsonl/rollout。
            let session_uuid = doc
                .get("codebuddy_session_uuid")
                .or_else(|| doc.get("codex_session_uuid"))
                .or_else(|| doc.get("session_uuid"))
                .or_else(|| doc.get("conversation_id"))
                .and_then(|v| v.as_str())
                .map(String::from);
            let transcript_path = doc
                .get("transcript_path")
                .and_then(|v| v.as_str())
                .map(String::from);
            let source = doc.get("source").and_then(|v| v.as_str()).unwrap_or("");
            let model = doc.get("model").and_then(|v| v.as_str()).map(String::from);

            if kode_core::session::backend::hook_resets_tokens(event_name) {
                reset_hook_tokens(session_id);
                if let Some(tx) = core_tx.filter(|_| session_id != 0) {
                    let _ = tx.send(CoreEvent::JsonlMeta {
                        id: session_id,
                        model: None,
                        native_title: false,
                        title: None,
                        session_uuid: None,
                        tokens_reset: true,
                        tokens: None,
                        input_tokens: None,
                        output_tokens: None,
                        cached_tokens: None,
                        cost_usd: None,
                        context_pct: None,
                    });
                }
            }

            // Do not publish model/session UUID before the GUI has validated
            // transcript_path against the tab backend. The targeted tail will
            // replay the authoritative metadata after that validation. Sending
            // JsonlMeta here allowed an inherited KODE_SESSION_ID from a nested
            // CLI to pollute its parent tab even when retarget itself was rejected.

            tracing::info!(
                %session_id,
                %source,
                uuid = ?session_uuid,
                transcript = ?transcript_path,
                "HookRelay: SessionStart → session_uuid_mapped"
            );

            bus.emit(EventEnvelope::new(
                session_id,
                "session.session_uuid_mapped",
                serde_json::json!({
                    "tab_id": session_id,
                    "session_uuid": session_uuid,
                    "transcript_path": transcript_path,
                    "source": source,
                    "model": model,
                }),
            ));
        }
        "afterAgentResponse" => {}
        "Stop" | "stop" => {
            // 这是 turn_finished 的权威信号 —— semantic.rs 不再基于 jsonl
            // `status=completed` emit(那条是"message 流完",一轮会有多条)。
            tracing::info!(%session_id, "HookRelay: Stop → turn_finished + attention_cleared");
            if let Some(tx) = core_tx {
                let _ = tx.send(CoreEvent::TurnHold {
                    id: session_id,
                    active: false,
                });
            }
            bus.emit(EventEnvelope::new(
                session_id,
                "session.turn_finished",
                serde_json::json!({
                    "status": "completed",
                    "summary": null,
                    "duration_ms": null,
                    "turn_id": null,
                    "lifecycle_applied": core_tx.is_some(),
                }),
            ));
            bus.emit(EventEnvelope::new(
                session_id,
                "session.attention_cleared",
                serde_json::json!({ "reason": "hook_Stop" }),
            ));
        }
        "PostToolUse" | "SubagentStop" | "SessionEnd" => {
            // Codex 的 permission / approval attention 可能来自 PermissionRequest
            // hook,而结束信号不是 UserPromptSubmit。工具完成或本轮结束时直接清除,
            // 避免 GUI banner 停在"等待回答"。
            // 注意:SubagentStop 是子 agent 停止,不是主 turn 结束,不 emit turn_finished。
            tracing::info!(%session_id, %event_name, "HookRelay: completion → attention_cleared");
            bus.emit(EventEnvelope::new(
                session_id,
                "session.attention_cleared",
                serde_json::json!({ "reason": format!("hook_{event_name}") }),
            ));
        }
        "PreCompact" => {
            // 这个 hook 事件暂不需要 relay 处理
            tracing::trace!(%session_id, %event_name, "HookRelay: ignored hook event");
        }
        other => {
            tracing::debug!(%session_id, %other, "HookRelay: unknown hook event");
        }
    }

    if let Some(usage) = kode_core::session::backend::hook_usage(event_name, &doc) {
        emit_hook_token_update(session_id, &usage, core_tx);
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct HookTokenAcc {
    input: u64,
    output: u64,
    cached: u64,
}

impl HookTokenAcc {
    fn total(self) -> u64 {
        self.input.saturating_add(self.output)
    }
}

fn hook_token_acc() -> &'static Mutex<HashMap<u64, HookTokenAcc>> {
    static ACC: OnceLock<Mutex<HashMap<u64, HookTokenAcc>>> = OnceLock::new();
    ACC.get_or_init(|| Mutex::new(HashMap::new()))
}

fn reset_hook_tokens(session_id: u64) {
    if let Ok(mut acc) = hook_token_acc().lock() {
        acc.remove(&session_id);
    }
    if let Ok(mut gens) = hook_token_generations().lock() {
        gens.remove(&session_id);
    }
}

fn emit_hook_token_update(
    session_id: u64,
    usage: &kode_core::session::backend::HookUsage,
    core_tx: Option<&mpsc::UnboundedSender<CoreEvent>>,
) {
    if let Some(generation_id) = usage.generation_id.as_ref() {
        let mut gens = hook_token_generations()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if gens.get(&session_id) == Some(generation_id) {
            return;
        }
        gens.insert(session_id, generation_id.clone());
    }
    let totals = add_hook_tokens(session_id, usage.input, usage.output, usage.cached);
    if let Some(core_tx) = core_tx {
        let _ = core_tx.send(CoreEvent::JsonlMeta {
            id: session_id,
            model: usage.model.clone(),
            native_title: false,
            title: None,
            session_uuid: usage.conversation_id.clone(),
            tokens_reset: false,
            tokens: Some(totals.total()),
            input_tokens: Some(totals.input),
            output_tokens: Some(totals.output),
            cached_tokens: (totals.cached > 0).then_some(totals.cached),
            cost_usd: None,
            context_pct: None,
        });
    }
}

fn hook_token_generations() -> &'static Mutex<HashMap<u64, String>> {
    static GENS: OnceLock<Mutex<HashMap<u64, String>>> = OnceLock::new();
    GENS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn resolve_hook_session_id(doc: &serde_json::Value) -> u64 {
    if let Some(raw) = doc.get("session_id").and_then(|v| v.as_str()) {
        if let Ok(id) = raw.parse::<u64>() {
            if id != 0 {
                return id;
            }
        }
        if let Some(tab) = kode_core::session::backend::tab_for_hook_conversation(raw) {
            return tab;
        }
    }
    for key in ["session_uuid", "conversation_id"] {
        if let Some(raw) = doc.get(key).and_then(|v| v.as_str()) {
            if let Some(tab) = kode_core::session::backend::tab_for_hook_conversation(raw) {
                return tab;
            }
        }
    }
    0
}

fn add_hook_tokens(session_id: u64, input: u64, output: u64, cached: u64) -> HookTokenAcc {
    let mut acc = hook_token_acc()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let entry = acc.entry(session_id).or_default();
    entry.input = entry.input.saturating_add(input);
    entry.output = entry.output.saturating_add(output);
    entry.cached = entry.cached.saturating_add(cached);
    *entry
}

/// 获取 Unix socket peer 凭据(仅用于日志)。
#[cfg(unix)]
fn peer_cred(stream: &UnixStream) -> Option<(u32, u32, u32)> {
    // peer_addr 返回 path 或 unnamed,不提供 uid/pid
    // 我们只做基本检查:socket 权限 0o600 已保证安全性
    let _ = stream.peer_addr().ok()?;
    Some((0, 0, 0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn concurrent_hosts_keep_their_own_hook_socket() {
        let first = HookRelay::new().await.unwrap();
        let second = HookRelay::new().await.unwrap();
        assert_ne!(first.socket_path(), second.socket_path());
        let client = UnixStream::connect(first.socket_path()).await.unwrap();
        let accepted =
            tokio::time::timeout(std::time::Duration::from_secs(1), first.listener.accept())
                .await
                .expect("second host stole the first host's socket")
                .unwrap();
        drop(client);
        drop(accepted);
        drop(second);
        assert!(first.socket_path().exists());
        UnixStream::connect(first.socket_path()).await.unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn named_pipe_relay_routes_codex_hook_payload() {
        let relay = HookRelay::new().await.unwrap();
        let pipe_path = relay.socket_path().to_path_buf();
        let bus = Arc::new(BridgeBus::new());
        let mut rx = bus.subscribe();
        let (core_tx, _core_rx) = tokio::sync::mpsc::unbounded_channel();
        let task = tokio::spawn(relay.run(Arc::clone(&bus), core_tx));

        use std::io::Write;
        let mut client = std::fs::OpenOptions::new()
            .write(true)
            .open(&pipe_path)
            .unwrap();
        client
            .write_all(
                b"{\"session_id\":\"42\",\"hook_event_name\":\"PermissionRequest\",\"tool_input\":{\"description\":\"named pipe works\"}}\n",
            )
            .unwrap();
        drop(client);

        let event = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
            .await
            .expect("named-pipe hook event timeout")
            .expect("named-pipe hook event");
        assert_eq!(event.r#type, "ask_user_question_hint");
        assert_eq!(event.session_id, 42);
        assert_eq!(event.payload["message"], "named pipe works");
        task.abort();
    }

    #[test]
    fn process_notification_permission_prompt() {
        let bus = Arc::new(BridgeBus::new());
        let mut rx = bus.subscribe();

        let json = r#"{
            "session_id": "42",
            "hook_event_name": "Notification",
            "notification_type": "permission_prompt",
            "message": "CodeBuddy needs your permission to use Bash"
        }"#;

        process_hook_json(json, &bus);

        let env = rx.try_recv().expect("should receive event");
        assert_eq!(env.r#type, "ask_user_question_hint");
        assert_eq!(env.session_id, 42);
        assert_eq!(
            env.payload["message"],
            "CodeBuddy needs your permission to use Bash"
        );
    }

    #[test]
    fn process_user_prompt_submit() {
        let bus = Arc::new(BridgeBus::new());
        let mut rx = bus.subscribe();

        let json = r#"{
            "session_id": "42",
            "hook_event_name": "UserPromptSubmit",
            "prompt": "hello world"
        }"#;

        process_hook_json(json, &bus);

        let env = rx.try_recv().expect("should receive event");
        assert_eq!(env.r#type, "session.attention_cleared");
        assert_eq!(env.session_id, 42);
    }

    #[test]
    fn opencode_plugin_prompt_binds_tab_session() {
        let bus = Arc::new(BridgeBus::new());
        let mut rx = bus.subscribe();
        process_hook_json(
            r#"{"session_id":"4242","hook_event_name":"UserPromptSubmit","opencode_session_uuid":"ses_abc"}"#,
            &bus,
        );
        assert_eq!(
            kode_core::session::opencode_tail::bound_session(4242).as_deref(),
            Some("ses_abc")
        );
        assert_eq!(rx.try_recv().unwrap().r#type, "session.attention_cleared");
    }

    #[test]
    fn process_codex_completion_clears_attention() {
        // PostToolUse / SubagentStop / SessionEnd 只清 attention,不 emit turn_finished
        // (SubagentStop 是子 agent 停,SessionEnd 是会话退出,都不是主 turn 结束)。
        for hook_event_name in ["PostToolUse", "SubagentStop", "SessionEnd"] {
            let bus = Arc::new(BridgeBus::new());
            let mut rx = bus.subscribe();

            let json = format!(
                r#"{{
                    "session_id": "42",
                    "hook_event_name": "{hook_event_name}"
                }}"#
            );

            process_hook_json(&json, &bus);

            let env = rx.try_recv().expect("should receive clear event");
            assert_eq!(env.r#type, "session.attention_cleared");
            assert_eq!(env.session_id, 42);
            assert_eq!(env.payload["reason"], format!("hook_{hook_event_name}"));
        }
    }

    #[test]
    fn process_stop_emits_turn_finished_and_clears_attention() {
        // Stop 是 codebuddy/claude 本轮 turn 真正结束的权威信号:
        // emit turn_finished(让 Event Center 显示 "Response complete")+
        // attention_cleared(关掉 awaiting answer banner)。
        let bus = Arc::new(BridgeBus::new());
        let mut rx = bus.subscribe();
        let (core_tx, mut core_rx) = tokio::sync::mpsc::unbounded_channel();

        let json = r#"{
            "session_id": "42",
            "hook_event_name": "Stop"
        }"#;

        process_hook_json_with_core_tx(json, &bus, &core_tx);

        match core_rx.try_recv().expect("turn hold release") {
            CoreEvent::TurnHold { id, active } => {
                assert_eq!(id, 42);
                assert!(!active);
            }
            event => panic!("unexpected event: {event:?}"),
        }

        let env1 = rx.try_recv().expect("should receive turn_finished");
        assert_eq!(env1.r#type, "session.turn_finished");
        assert_eq!(env1.session_id, 42);
        assert_eq!(env1.payload["status"], "completed");
        assert_eq!(env1.payload["lifecycle_applied"], true);

        let env2 = rx.try_recv().expect("should receive attention_cleared");
        assert_eq!(env2.r#type, "session.attention_cleared");
        assert_eq!(env2.session_id, 42);
        assert_eq!(env2.payload["reason"], "hook_Stop");
    }

    #[test]
    fn stop_and_next_submit_have_one_ordered_lifecycle_owner() {
        let bus = Arc::new(BridgeBus::new());
        let mut events = bus.subscribe();
        let (tx, mut core) = tokio::sync::mpsc::unbounded_channel();
        for event in ["Stop", "UserPromptSubmit"] {
            process_hook_json_with_core_tx(
                &serde_json::json!({"session_id":"42", "hook_event_name":event}).to_string(),
                &bus,
                &tx,
            );
        }
        assert!(matches!(
            core.try_recv().unwrap(),
            CoreEvent::TurnHold {
                id: 42,
                active: false
            }
        ));
        assert!(matches!(
            core.try_recv().unwrap(),
            CoreEvent::TurnHold {
                id: 42,
                active: true
            }
        ));
        let completion = events.try_recv().unwrap();
        assert_eq!(completion.r#type, "session.turn_finished");
        // Even if the bus consumer lags behind the next submit, it must not
        // apply this completion again after the core consumer held the new turn.
        assert_eq!(completion.payload["lifecycle_applied"], true);
    }

    #[test]
    fn process_pretooluse_mode() {
        let bus = Arc::new(BridgeBus::new());
        let mut rx = bus.subscribe();

        let json = r#"{
            "session_id": "42",
            "hook_event_name": "PreToolUse",
            "tool_name": "Bash",
            "permission_mode": "plan"
        }"#;

        process_hook_json(json, &bus);

        let env = rx.try_recv().expect("should receive event");
        assert_eq!(env.r#type, "session.mode_changed");
        assert_eq!(env.payload["mode"], "plan");
    }

    #[test]
    fn process_config_change_emits_model_meta() {
        let bus = Arc::new(BridgeBus::new());
        let (core_tx, mut core_rx) = tokio::sync::mpsc::unbounded_channel();
        process_hook_json_with_core_tx(
            r#"{"session_id":"42","hook_event_name":"ConfigChange","model":"hy3-ioa"}"#,
            &bus,
            &core_tx,
        );
        match core_rx.try_recv().expect("model metadata") {
            CoreEvent::JsonlMeta { id, model, .. } => {
                assert_eq!(id, 42);
                assert_eq!(model.as_deref(), Some("hy3-ioa"));
            }
            event => panic!("unexpected event: {event:?}"),
        }
    }

    #[test]
    fn process_codex_session_start_maps_transcript_path() {
        let bus = Arc::new(BridgeBus::new());
        let mut rx = bus.subscribe();
        let (core_tx, mut core_rx) = tokio::sync::mpsc::unbounded_channel();

        let json = r#"{
            "session_id": "42",
            "hook_event_name": "SessionStart",
            "codex_session_uuid": "codex-uuid",
            "transcript_path": "/tmp/rollout.jsonl",
            "source": "startup",
            "model": "gpt-5"
        }"#;

        process_hook_json_with_core_tx(json, &bus, &core_tx);

        assert!(core_rx.try_recv().is_err());

        let env = rx.try_recv().expect("should receive event");
        assert_eq!(env.r#type, "session.session_uuid_mapped");
        assert_eq!(env.session_id, 42);
        assert_eq!(env.payload["session_uuid"], "codex-uuid");
        assert_eq!(env.payload["transcript_path"], "/tmp/rollout.jsonl");
        assert_eq!(env.payload["source"], "startup");
        assert_eq!(env.payload["model"], "gpt-5");
    }

    #[test]
    fn compact_retargets_without_publishing_unvalidated_metadata() {
        let bus = Arc::new(BridgeBus::new());
        let (core_tx, mut core_rx) = tokio::sync::mpsc::unbounded_channel();
        process_hook_json_with_core_tx(
            r#"{"session_id":"42","hook_event_name":"SessionStart","codex_session_uuid":"codex-uuid","source":"compact"}"#,
            &bus,
            &core_tx,
        );
        assert!(core_rx.try_recv().is_err());
    }

    #[test]
    fn process_cursor_after_agent_response_accumulates_tokens() {
        let bus = Arc::new(BridgeBus::new());
        let (core_tx, mut core_rx) = tokio::sync::mpsc::unbounded_channel();
        reset_hook_tokens(77);
        process_hook_json_with_core_tx(
            r#"{"session_id":"77","hook_event_name":"afterAgentResponse","conversation_id":"chat-1","model":"grok-4.6","input_tokens":100,"output_tokens":20,"cache_read_tokens":10}"#,
            &bus,
            &core_tx,
        );
        process_hook_json_with_core_tx(
            r#"{"session_id":"77","hook_event_name":"afterAgentResponse","input_tokens":50,"output_tokens":5}"#,
            &bus,
            &core_tx,
        );
        let first = core_rx.try_recv().expect("first token event");
        let second = core_rx.try_recv().expect("second token event");
        match (first, second) {
            (
                CoreEvent::JsonlMeta {
                    tokens: Some(t1),
                    input_tokens: Some(i1),
                    output_tokens: Some(o1),
                    cached_tokens: Some(c1),
                    ..
                },
                CoreEvent::JsonlMeta {
                    tokens: Some(t2),
                    input_tokens: Some(i2),
                    output_tokens: Some(o2),
                    ..
                },
            ) => {
                assert_eq!((t1, i1, o1, c1), (120, 100, 20, 10));
                assert_eq!((t2, i2, o2), (175, 150, 25));
            }
            other => panic!("unexpected events: {other:?}"),
        }
    }

    #[test]
    fn cursor_session_start_resets_visible_token_totals() {
        let bus = Arc::new(BridgeBus::new());
        let (core_tx, mut core_rx) = tokio::sync::mpsc::unbounded_channel();
        process_hook_json_with_core_tx(
            r#"{"session_id":"79","hook_event_name":"sessionStart","conversation_id":"cursor-chat-2"}"#,
            &bus,
            &core_tx,
        );
        assert!(matches!(
            core_rx.try_recv(),
            Ok(CoreEvent::JsonlMeta {
                id: 79,
                tokens_reset: true,
                ..
            })
        ));
    }

    #[test]
    fn process_cursor_stop_applies_tokens_once_per_generation() {
        let bus = Arc::new(BridgeBus::new());
        let (core_tx, mut core_rx) = tokio::sync::mpsc::unbounded_channel();
        reset_hook_tokens(78);
        process_hook_json_with_core_tx(
            r#"{"session_id":"78","hook_event_name":"afterAgentResponse","generation_id":"g1","input_tokens":10,"output_tokens":2}"#,
            &bus,
            &core_tx,
        );
        process_hook_json_with_core_tx(
            r#"{"session_id":"78","hook_event_name":"stop","generation_id":"g1","input_tokens":10,"output_tokens":2}"#,
            &bus,
            &core_tx,
        );
        let first = core_rx.try_recv().expect("token event");
        match first {
            CoreEvent::JsonlMeta {
                tokens: Some(12),
                input_tokens: Some(10),
                output_tokens: Some(2),
                ..
            } => {}
            other => panic!("unexpected event: {other:?}"),
        }
        assert!(matches!(
            core_rx.try_recv(),
            Ok(CoreEvent::TurnHold {
                id: 78,
                active: false
            })
        ));
        assert!(core_rx.try_recv().is_err(), "stop must not double-count");
    }

    #[test]
    fn process_cursor_conversation_uuid_routes_to_bound_tab() {
        let bus = Arc::new(BridgeBus::new());
        let (core_tx, mut core_rx) = tokio::sync::mpsc::unbounded_channel();
        reset_hook_tokens(91);
        kode_core::session::backend::bind_hook_conversation(
            "e3e9a409-7742-49e5-97ef-e3adccf24df9",
            91,
        );
        process_hook_json_with_core_tx(
            r#"{"session_id":"e3e9a409-7742-49e5-97ef-e3adccf24df9","hook_event_name":"stop","model":"grok-4.6","input_tokens":8,"output_tokens":1}"#,
            &bus,
            &core_tx,
        );
        assert!(matches!(
            core_rx.try_recv(),
            Ok(CoreEvent::TurnHold {
                id: 91,
                active: false
            })
        ));
        match core_rx.try_recv().expect("routed token event") {
            CoreEvent::JsonlMeta {
                id: 91,
                tokens: Some(9),
                ..
            } => {}
            other => panic!("unexpected event: {other:?}"),
        }
    }

    #[test]
    fn process_permission_request_attention() {
        let bus = Arc::new(BridgeBus::new());
        let mut rx = bus.subscribe();

        let json = r#"{
            "session_id": "42",
            "hook_event_name": "PermissionRequest",
            "tool_name": "Bash",
            "tool_input": {"description": "Run cargo test"}
        }"#;

        process_hook_json(json, &bus);

        let env = rx.try_recv().expect("should receive event");
        assert_eq!(env.r#type, "ask_user_question_hint");
        assert_eq!(env.session_id, 42);
        assert_eq!(env.payload["message"], "Run cargo test");
    }

    #[test]
    fn process_unknown_event_ignored() {
        let bus = Arc::new(BridgeBus::new());
        let mut rx = bus.subscribe();

        let json = r#"{
            "session_id": "42",
            "hook_event_name": "UnknownEvent"
        }"#;

        process_hook_json(json, &bus);

        // 不应该有事件被 emit
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn process_no_session_id_skipped() {
        let bus = Arc::new(BridgeBus::new());
        let mut rx = bus.subscribe();

        let json = r#"{
            "hook_event_name": "Notification",
            "notification_type": "permission_prompt"
        }"#;

        process_hook_json(json, &bus);

        assert!(rx.try_recv().is_err());
    }
}
