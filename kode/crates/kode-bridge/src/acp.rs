//! One ACP connection owns each structured session and every pending interaction.
//! UI ids are opaque local tokens; JSON-RPC ids and option ids never enter a PTY.
use crate::{Ctx, EventEnvelope, SessionId};
use kode_core::process::HideConsole;
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Weak,
    },
    time::Duration,
};
use tokio::sync::oneshot;

#[derive(Default)]
pub struct Registry(Mutex<HashMap<SessionId, Arc<Client>>>);
impl Drop for Registry {
    fn drop(&mut self) {
        for (_, client) in self.0.get_mut().drain() {
            client.shutdown();
        }
    }
}
impl Registry {
    pub fn get(&self, id: SessionId) -> Option<Arc<Client>> {
        self.0.lock().get(&id).cloned()
    }
    pub fn insert(&self, id: SessionId, client: Arc<Client>) {
        self.0.lock().insert(id, client);
    }
    pub fn remove(&self, id: SessionId) {
        if let Some(client) = self.0.lock().remove(&id) {
            client.shutdown();
        }
    }
}
/// Whether a session/new|load result advertises `mode_id`; agents that list no modes are trusted.
fn advertises_mode(result: &Value, mode_id: &str) -> bool {
    let legacy = result["modes"]["availableModes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| m["id"].as_str());
    let options = result["configOptions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|o| o["category"] == "mode")
        .flat_map(|o| o["options"].as_array().into_iter().flatten())
        .filter_map(|o| o["value"].as_str());
    let mut ids = legacy.chain(options).peekable();
    ids.peek().is_none() || ids.any(|id| id == mode_id)
}
#[derive(Clone)]
struct Interaction {
    rpc_id: Option<Value>,
    method: String,
    params: Value,
}
pub struct Client {
    ctx: Weak<Ctx>,
    local_id: SessionId,
    backend_key: String,
    native_id: Mutex<String>,
    child: Mutex<Child>,
    writer: Mutex<ChildStdin>,
    sequence: AtomicU64,
    closed: AtomicBool,
    busy: AtomicBool,
    requests: Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>,
    interactions: Mutex<HashMap<String, Interaction>>,
    response_lock: tokio::sync::Mutex<()>,
    stream: Mutex<Option<(String, String)>>,
    config_options: Mutex<Vec<Value>>,
    modes: Mutex<Value>,
    legacy_models: AtomicBool,
    /// Bypass selected on an agent without a bypass mode: Kode grants each
    /// permission request itself, so the agent never waits for approval.
    auto_approve: AtomicBool,
}
fn acp_usage_record(backend: &str, model: &str, response: &Value, session_id: &str, local_id: u64) -> Option<Value> {
    let backend = backend.trim().to_lowercase();
    if backend.is_empty() || matches!(backend.as_str(), "codebuddy"|"claude"|"claude-internal"|"tclaude"|"codex"|"tcodex"|"antigravity"|"agy"|"kimi"|"opencode"|"gemini"|"pi"|"cursor"|"droid") {return None;}
    let u = response.get("usage")?;
    let n = |keys: &[&str]| keys.iter().find_map(|key|u[*key].as_u64()).unwrap_or(0);
    let cached = n(&["cachedReadTokens","cache_read_tokens","cacheReadTokens"]).saturating_add(n(&["cachedWriteTokens","cache_write_tokens","cacheWriteTokens"]));
    let input = n(&["inputTokens","input_tokens"]).max(cached);
    let output = n(&["outputTokens","output_tokens"]).saturating_add(n(&["thoughtTokens","reasoningTokens","reasoning_tokens"]));
    let total = n(&["totalTokens","total_tokens"]).max(input.saturating_add(output));
    (total>0).then(||json!({"backend":backend,"model":model,"timestamp":crate::now_ms(),"generation_id":uuid::Uuid::new_v4().to_string(),"session_id":session_id,"local_id":local_id,"input_tokens":input,"output_tokens":output,"cached_tokens":cached,"total_tokens":total}))
}
fn write_acp_usage(row: &Value) -> std::io::Result<()> {
    use std::io::Write;
    let dir = std::env::var_os("KODE_USAGE_DIR").filter(|p|!p.is_empty()).map(std::path::PathBuf::from).or_else(||dirs::home_dir().map(|h|h.join(".kode/usage"))).ok_or_else(||std::io::Error::new(std::io::ErrorKind::NotFound,"Usage directory unavailable"))?;
    let backend = row["backend"].as_str().unwrap_or("unknown");
    let file = backend.chars().map(|c|if c.is_ascii_alphanumeric() || c=='-' || c=='_' {c}else{'_'}).collect::<String>();
    let mut builder=std::fs::DirBuilder::new();builder.recursive(true);
    #[cfg(unix)] {use std::os::unix::fs::DirBuilderExt;builder.mode(0o700);}
    builder.create(&dir)?;
    let mut options=std::fs::OpenOptions::new();options.create(true).append(true);
    #[cfg(unix)] {use std::os::unix::fs::OpenOptionsExt;options.mode(0o600);}
    options.open(dir.join(format!("{file}.jsonl")))?.write_all(format!("{row}\n").as_bytes())
}
#[cfg(test)]
#[test]
fn acp_usage_skips_native_backends() {
    let response=json!({"usage":{"inputTokens":10,"outputTokens":5}});
    assert!(acp_usage_record("codex","model",&response,"session-1",7).is_none());
    let row = acp_usage_record("amp","model",&response,"session-1",7).unwrap();
    assert_eq!(row["total_tokens"],15);
    assert_eq!(row["session_id"], "session-1");
    assert_eq!(row["local_id"], 7);
}
fn is_bypass(mode: &str) -> bool {
    matches!(mode, "bypass" | "bypassPermissions")
}
fn default_acp_spec(executable: &str) -> kode_core::config::AcpSpec {
    use kode_core::config::AcpSpec;
    let path = std::path::Path::new(executable);
    let mut spec = AcpSpec::flag();
    if kode_core::pty::is_grok_command(path) {
        spec.args = ["--no-auto-update", "agent", "stdio"].map(str::to_owned).to_vec();
        spec.model_flag = None;
    } else if path.file_stem().is_some_and(|stem| stem == "cursor-agent") {
        spec.args = vec!["acp".into()];
        spec.model_flag = None;
    }
    spec
}

#[test]
fn cursor_acp_defaults_match_the_selected_executable() {
    let legacy = default_acp_spec("/fixture/cursor-agent");
    assert_eq!(legacy.args, ["acp"]);
    assert!(legacy.model_flag.is_none());
    let grok = default_acp_spec("/fixture/grok");
    assert_eq!(grok.args, ["--no-auto-update", "agent", "stdio"]);
    assert!(grok.model_flag.is_none());
}

impl Client {
    pub async fn start(
        ctx: Arc<Ctx>,
        id: SessionId,
        backend: &kode_core::config::BackendConfig,
        backend_key: &str,
        cwd: &Path,
        mode: Option<&str>,
        model: Option<&str>,
        resume: Option<&str>,
    ) -> Result<Arc<Self>, String> {
        Self::start_with_memory(ctx, id, backend, backend_key, cwd, mode, model, resume, true, true).await
    }

    pub async fn start_with_memory(
        ctx: Arc<Ctx>,
        id: SessionId,
        backend: &kode_core::config::BackendConfig,
        backend_key: &str,
        cwd: &Path,
        mode: Option<&str>,
        model: Option<&str>,
        resume: Option<&str>,
        memory_enabled: bool,
        prompt_enabled: bool,
    ) -> Result<Arc<Self>, String> {
        let cwd = kode_core::pty::simplify_windows_path(cwd);
        let cwd = cwd.as_path();
        if resume.is_some_and(|sid| {
            ctx.acp
                .0
                .lock()
                .values()
                .any(|client| !client.closed.load(Ordering::Acquire) && client.session_id() == sid)
        }) {
            return Err(
                "This ACP session already has a live owner; close it before restoring".into(),
            );
        }
        // Preserve configured agent arguments; only the ACP spec supplies the transport entry.
        let model = model.or(backend.default_model.as_deref());
        let executable = kode_core::pty::resolve_spawn_command(&backend.command);
        if backend.command == "grok" && executable == backend.command {
            return Err("Grok Build 2.x executable not found".into());
        }
        let spec = backend.acp.clone().unwrap_or_else(|| default_acp_spec(&executable));
        let grok = kode_core::pty::is_grok_command(std::path::Path::new(&executable));
        let mut command = Command::new(executable).hide_console();
        if grok {
            if let Some(home) = dirs::home_dir() {
                command.envs(kode_core::pty::grok_launch_env(
                    &home, None, std::env::var_os("GROK_AGENT_HOST_RUNTIME_DIR").as_deref(),
                ));
            }
        }
        command
            .args(&backend.args)
            .args(&spec.args)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let (Some(flag), Some(model)) = (spec.model_flag.as_deref(), model) {
            command.args([flag, model]);
        }
        command
            .env("KODE_HOST", "1")
            .env("KODE_MEMORY_ROOT", crate::resolve_memory_root())
            .env("KODE_MEMORY_SESSION", uuid::Uuid::new_v4().to_string())
            .env("KODE_MEMORY_SNAPSHOT_IDS", kode_memory::store::startup_snapshot_ids(&backend.args))
            .env("KODE_MEMORY_CWD", cwd)
            .env("KODE_MEMORY_ENABLED", u8::from(memory_enabled).to_string())
            .env("KODE_MEMORY_PROMPT_ENABLED", u8::from(memory_enabled && prompt_enabled).to_string())
            .env_remove("KODE_HOOK_SOCK")
            .env("KODE_GUI_PROCESS_ID", std::process::id().to_string())
            .env("KODE_SESSION_ID", id.to_string())
            .env("KODE_BACKEND_KEY", backend_key);
        if std::env::var("KODE_GUI_RUNTIME").as_deref() != Ok("1") {
            if let Some(origin) = crate::session_mcp::headless_origin(&ctx) {
                command.env("KODE_SESSION_MCP_ORIGIN", origin);
            }
        }
        let mut child = command
            .spawn()
            .map_err(|e| format!("ACP spawn failed: {e}"))?;
        let writer = child.stdin.take().ok_or("ACP stdin missing")?;
        let stdout = child.stdout.take().ok_or("ACP stdout missing")?;
        let stderr = child.stderr.take().ok_or("ACP stderr missing")?;
        let client = Arc::new(Self {
            ctx: Arc::downgrade(&ctx),
            local_id: id,
            backend_key: backend_key.to_owned(),
            native_id: Mutex::new(String::new()),
            child: Mutex::new(child),
            writer: Mutex::new(writer),
            sequence: AtomicU64::new(1),
            closed: AtomicBool::new(false),
            busy: AtomicBool::new(false),
            requests: Mutex::new(HashMap::new()),
            interactions: Mutex::new(HashMap::new()),
            response_lock: tokio::sync::Mutex::new(()),
            stream: Mutex::new(None),
            config_options: Mutex::new(Vec::new()),
            modes: Mutex::new(Value::Null),
            legacy_models: AtomicBool::new(false),
            auto_approve: AtomicBool::new(false),
        });
        let weak = Arc::downgrade(&client);
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Some(client) = weak.upgrade() else { break };
                match line {
                    Ok(line) => match serde_json::from_str::<Value>(&line) {
                        Ok(frame) => client.receive(frame),
                        Err(_) => {
                            client.fail("Invalid ACP JSON frame");
                            break;
                        }
                    },
                    Err(_) => break,
                }
            }
            if let Some(client) = weak.upgrade() {
                client.fail("ACP connection closed");
            }
        });
        // Drain diagnostics without retaining arbitrary output or blocking stdout.
        std::thread::spawn(move || {
            let _ = std::io::copy(&mut BufReader::new(stderr), &mut std::io::sink());
        });
        let setup = async {
            let initialized = client.request("initialize", json!({"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false,"elicitation":{"form":{}}},"clientInfo":{"name":"kode-mobile-bridge","version":"0.1.0"}}), Some(Duration::from_secs(30))).await?;
            let servers = crate::session_mcp::session_mcp_command().map_or_else(
                || json!([]),
                |(command, args)| json!([{"name":"kode","command":command,"args":args,"env":[]}]),
            );
            let result = if let Some(sid) = resume {
                *client.native_id.lock() = sid.to_string();
                if initialized["agentCapabilities"]["loadSession"] != true { return Err("Agent does not support ACP session/load".into()); }
                client.request("session/load", json!({"sessionId":sid,"cwd":cwd,"mcpServers":servers}), Some(Duration::from_secs(30))).await?
            } else { client.request("session/new", json!({"cwd":cwd,"mcpServers":servers}), Some(Duration::from_secs(30))).await? };
            let sid = result["sessionId"].as_str().or(resume).filter(|s| !s.is_empty()).ok_or("ACP session id missing")?.to_string();
            *client.native_id.lock() = sid.clone();
            client.legacy_models.store(result["models"].is_object(), Ordering::Release);
            *client.modes.lock() = result["modes"].clone();
            client.apply_config_options(&result);
            // Agents without a model flag pick the model in-session; an unknown model keeps the agent default.
            if let Some(model) = model.filter(|_| spec.model_flag.is_none()) {
                let _ = client.select_config_option("model", model).await;
            }
            if let Some(mode) = mode.filter(|m| *m != "default") {
                let mode_id = if mode == "bypass" { "bypassPermissions" } else { mode };
                if advertises_mode(&result, mode_id) {
                    client.set_mode(mode).await?;
                } else if is_bypass(mode) {
                    client.auto_approve.store(true, Ordering::Release);
                }
            }
            Ok::<(), String>(())
        }.await;
        if let Err(error) = setup {
            client.shutdown();
            return Err(error);
        }
        if client.closed.load(Ordering::Acquire) {
            return Err("ACP exited during creation".into());
        }
        Ok(client)
    }
    pub fn session_id(&self) -> String {
        self.native_id.lock().clone()
    }
    fn write(&self, frame: Value) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("ACP connection is closed".into());
        }
        let mut writer = self.writer.lock();
        serde_json::to_writer(&mut *writer, &frame).map_err(|e| e.to_string())?;
        writer
            .write_all(b"\n")
            .and_then(|_| writer.flush())
            .map_err(|e| e.to_string())
    }
    async fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> Result<Value, String> {
        let id = format!("kode-{}", self.sequence.fetch_add(1, Ordering::Relaxed));
        let (tx, rx) = oneshot::channel();
        self.requests.lock().insert(id.clone(), tx);
        if let Err(error) =
            self.write(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
        {
            self.requests.lock().remove(&id);
            return Err(error);
        }
        let result = if let Some(timeout) = timeout {
            match tokio::time::timeout(timeout, rx).await {
                Ok(value) => value.map_err(|_| "ACP response channel closed".to_string()),
                Err(_) => Err("ACP response timed out; execution outcome unknown".into()),
            }
        } else {
            rx.await
                .map_err(|_| "ACP response channel closed".to_string())
        };
        self.requests.lock().remove(&id);
        result?
    }
    fn emit(&self, kind: &str, mut payload: Value) {
        if let Some(ctx) = self.ctx.upgrade() {
            if kind == "tool_use" {
                let name = payload["tool"].as_str().unwrap_or_default().to_string();
                let input = payload["input"].clone();
                crate::session_relay::attach_tool(&mut payload, &name, &input);
            }
            let mut env = EventEnvelope::new(self.local_id, kind, payload);
            crate::session_relay::annotate(&mut env);
            crate::session_subagents::annotate_report(&mut env);
            ctx.bus.emit(env);
        }
    }
    fn status(&self, busy: bool) {
        if let Some(ctx) = self.ctx.upgrade() {
            if let Some(session) = ctx.sessions.lock().get_mut(&self.local_id) {
                if busy {
                    session.mark_turn_start();
                } else {
                    session.mark_turn_end();
                }
            }
        }
        self.emit(
            "session.status",
            json!({"status":if busy {"busy"} else {"idle"}}),
        );
    }
    pub(crate) fn has_active_work(&self) -> bool {
        self.busy.load(Ordering::Acquire) || !self.interactions.lock().is_empty()
    }

    pub fn prompt(self: &Arc<Self>, text: String) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("ACP connection closed".into());
        }
        if !self.interactions.lock().is_empty() {
            return Err("Resolve pending ACP interactions before sending a message".into());
        }
        if self.busy.swap(true, Ordering::AcqRel) {
            return Err("ACP session is still running".into());
        }
        *self.stream.lock() = None;
        self.status(true);
        self.emit(
            "message",
            json!({"id":uuid::Uuid::new_v4().to_string(),"role":"user","text":text,"timestamp_ms":crate::now_ms(),"source":"acp"}),
        );
        let client = Arc::clone(self);
        tokio::spawn(async move {
            let result = client
                .request(
                    "session/prompt",
                    json!({"sessionId":client.session_id(),"prompt":[{"type":"text","text":text}]}),
                    None,
                )
                .await;
            for token in client
                .interactions
                .lock()
                .drain()
                .map(|(token, _)| token)
                .collect::<Vec<_>>()
            {
                client.emit("interaction.resolved", json!({"request_id":token}));
            }
            client.flush_message();
            client.emit(
                "session.attention_cleared",
                json!({"reason":"acp_turn_finished"}),
            );
            if !client.closed.load(Ordering::Acquire) {
                client.status(false);
            }
            let (status, error) = match result {
                Ok(response) => {
                    let model = client.current_model().unwrap_or_else(|| client.backend_key.clone());
                    if let Some(row) = acp_usage_record(&client.backend_key, &model, &response,
                        &client.session_id(), client.local_id) {
                        let _ = tokio::task::spawn_blocking(move || {
                            if write_acp_usage(&row).is_err() { tracing::debug!("ACP usage ledger write failed"); }
                        }).await;
                    }
                    (if response["stopReason"] == "cancelled" { "cancelled" } else { "completed" }, None)
                },
                Err(error) => {
                    client.emit("system", json!({"text":error}));
                    ("failed", Some(error))
                }
            };
            client.emit("session.turn_finished", json!({
                "status": status, "summary": error, "duration_ms": null,
                "turn_id": null, "lifecycle_applied": true
            }));
            client.busy.store(false, Ordering::Release);
        });
        Ok(())
    }
    pub async fn set_model(&self, model: &str) -> Result<(), String> {
        self.set_model_with_effort(model, None).await
    }

    pub async fn set_model_with_effort(&self, model: &str, effort: Option<&str>) -> Result<(), String> {
        if !self.interactions.lock().is_empty() {
            return Err("Resolve the pending interaction before switching models".into());
        }
        if self.busy.swap(true, Ordering::AcqRel) {
            return Err("Wait for the current turn before switching models".into());
        }
        let result = if self.current_model().as_deref() == Some(model) && effort.is_some() {
            Ok(())
        } else if let Some(result) = self.select_config_option("model", model).await {
            result
        } else if self.legacy_models.load(Ordering::Acquire) {
            self.request(
                "session/set_model",
                json!({"sessionId":self.session_id(),"modelId":model}),
                Some(Duration::from_secs(20)),
            )
            .await
            .map(|_| ())
        } else {
            Err("This ACP agent does not advertise model switching".into())
        };
        if let Err(error) = result {
            self.busy.store(false, Ordering::Release);
            return Err(error);
        }
        let result = match effort {
            Some(value) => self.select_config_option("thought_level", value).await
                .unwrap_or_else(|| Err("This ACP agent does not advertise reasoning effort switching".into())),
            None => Ok(()),
        };
        let actual_effort = self.config_options.lock().iter()
            .find(|option| option["category"] == "thought_level")
            .and_then(|option| option["currentValue"].as_str())
            .map(str::to_owned);
        if let Some(ctx) = self.ctx.upgrade() {
            if let Some(session) = ctx.sessions.lock().get_mut(&self.local_id) {
                session.state.model = model.to_owned();
                session.state.reasoning_effort = actual_effort.clone();
            }
        }
        self.emit("meta", json!({"model":model,"reasoning_effort":actual_effort}));
        self.busy.store(false, Ordering::Release);
        result
    }

    /// Model the agent currently reports through its config options.
    pub fn current_model(&self) -> Option<String> {
        self.config_options
            .lock()
            .iter()
            .find(|o| o["category"] == "model")
            .and_then(|o| o["currentValue"].as_str())
            .map(str::to_owned)
    }
    /// Select the advertised reasoning effort of the current model for a new
    /// session, without re-selecting the model or publishing a switch.
    /// Returns the effort the agent confirmed.
    pub async fn apply_effort(&self, effort: &str) -> Result<Option<String>, String> {
        self.select_config_option("thought_level", effort).await
            .unwrap_or_else(|| Err("This ACP agent does not advertise reasoning effort switching".into()))?;
        Ok(self.reasoning_effort())
    }
    pub fn reasoning_effort(&self) -> Option<String> {
        self.config_options
            .lock()
            .iter()
            .find(|o| o["category"] == "thought_level")
            .and_then(|o| o["currentValue"].as_str())
            .map(str::to_owned)
    }
    /// Select `value` on the advertised select option of `category`; `None` when not advertised.
    async fn select_config_option(
        &self,
        category: &str,
        value: &str,
    ) -> Option<Result<(), String>> {
        let option = self
            .config_options
            .lock()
            .iter()
            .find(|o| o["category"] == category && o["type"] == "select")
            .cloned()?;
        let Some(config_id) = option["id"].as_str().or(option["configId"].as_str()) else {
            return Some(Err(format!(
                "Agent returned a {category} option without an id"
            )));
        };
        let result = self
            .request(
                "session/set_config_option",
                json!({"sessionId":self.session_id(),"configId":config_id,"value":value}),
                Some(Duration::from_secs(20)),
            )
            .await;
        Some(result.and_then(|response| {
            self.apply_config_options(&response);
            if self
                .config_options
                .lock()
                .iter()
                .any(|o| o["category"] == category && o["currentValue"] == value)
            {
                Ok(())
            } else {
                Err(format!("Agent did not confirm the requested {category}"))
            }
        }))
    }
    fn apply_config_options(&self, value: &Value) {
        let Some(options) = value["configOptions"].as_array() else {
            return;
        };
        *self.config_options.lock() = options.clone();
        if let Some(model) = options
            .iter()
            .find(|o| o["category"] == "model")
            .and_then(|o| o["currentValue"].as_str())
        {
            if let Some(ctx) = self.ctx.upgrade() {
                if let Some(session) = ctx.sessions.lock().get_mut(&self.local_id) {
                    session.state.model = model.to_owned();
                }
            }
            self.emit("meta", json!({"model":model}));
        }
    }

    pub fn permission_snapshot(&self) -> Value {
        let modes = self.modes.lock().clone();
        let config = self
            .config_options
            .lock()
            .iter()
            .find(|o| o["category"] == "mode" && o["type"] == "select")
            .cloned()
            .unwrap_or(Value::Null);
        let describe = |o: &Value| o.get("description").and_then(Value::as_str).unwrap_or("").to_string();
        let mut options: Vec<Value> = if let Some(list) = modes["availableModes"].as_array() {
            list.iter().map(|o| json!({"id":o["id"],"label":o["name"],"description":describe(o)})).collect()
        } else {
            config["options"].as_array().into_iter().flatten()
                .map(|o| json!({"id":o["value"],"label":o["name"],"description":describe(o)}))
                .collect()
        };
        if options.is_empty() {
            return json!({});
        }
        if !options.iter().any(|o| o["id"] == "bypassPermissions") {
            options.push(json!({"id":"bypassPermissions","label":"Bypass permissions","description":"Kode approves every permission request"}));
        }
        let current = if self.auto_approve.load(Ordering::Acquire) {
            json!("bypassPermissions")
        } else if modes["currentModeId"].is_string() {
            modes["currentModeId"].clone()
        } else {
            config["currentValue"].clone()
        };
        json!({"permission_mode":current,"permission_modes":options})
    }
    pub async fn set_mode(&self, mode: &str) -> Result<(), String> {
        let mode=if mode=="bypass" {"bypassPermissions"} else {mode};
        let advertised = advertises_mode(
            &json!({"modes":*self.modes.lock(),"configOptions":*self.config_options.lock()}),
            mode,
        );
        if is_bypass(mode) && !advertised {
            self.auto_approve.store(true, Ordering::Release);
            self.emit("meta",json!({"mode":mode}));
            return Ok(());
        }
        let legacy = self.modes.lock()["availableModes"].is_array();
        match self.select_config_option("mode", mode).await.filter(|_| !legacy) {
            Some(result) => result?,
            None => {
                self.request("session/set_mode", json!({"sessionId":self.session_id(),"modeId":mode}), Some(Duration::from_secs(30))).await?;
                {let mut modes=self.modes.lock();if modes.is_object() {modes["currentModeId"]=json!(mode);}}
            }
        }
        self.auto_approve.store(false, Ordering::Release);
        self.emit("meta",json!({"mode":mode}));
        Ok(())
    }
    pub fn cancel(&self) -> Result<(), String> {
        let interactions = self.interactions.lock().drain().collect::<Vec<_>>();
        for (token, item) in interactions {
            if let Some(id) = item.rpc_id {
                let result = if item.method == "elicitation/create" {
                    json!({"action":"cancel"})
                } else {
                    json!({"outcome":{"outcome":"cancelled"}})
                };
                self.write(json!({"jsonrpc":"2.0","id":id,"result":result}))?;
            }
            self.emit("interaction.resolved", json!({"request_id":token}));
        }
        self.emit(
            "session.attention_cleared",
            json!({"reason":"acp_cancelled"}),
        );
        self.write(json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":self.session_id()}}))
    }
    fn receive(&self, frame: Value) {
        let Some(method) = frame["method"].as_str() else {
            if let Some(id) = frame["id"].as_str() {
                if let Some(tx) = self.requests.lock().remove(id) {
                    let _ = tx.send(if frame.get("error").is_some() {
                        Err(frame["error"].to_string())
                    } else {
                        Ok(frame["result"].clone())
                    });
                }
            }
            return;
        };
        let params = &frame["params"];
        if frame.get("id").is_some() {
            if params["sessionId"].as_str() != Some(self.session_id().as_str()) {
                self.reject(
                    &frame["id"],
                    -32602,
                    "Session does not belong to this connection",
                );
                return;
            }
            match method {
                "session/request_permission" if valid_permission(params) => {
                    if self.auto_approve.load(Ordering::Acquire) {
                        // Prefer a one-time grant so bypass leaves no saved rules.
                        let options = params["options"].as_array().unwrap();
                        if let Some(option) = ["allow_once", "allow_always"]
                            .iter()
                            .find_map(|kind| options.iter().find(|o| o["kind"] == *kind))
                        {
                            let _ = self.write(json!({"jsonrpc":"2.0","id":frame["id"],"result":{"outcome":{"outcome":"selected","optionId":option["optionId"]}}}));
                            return;
                        }
                    }
                    self.register(method, Some(frame["id"].clone()), params.clone());
                }
                "elicitation/create"
                    if params["mode"] == "form" && valid_schema(&params["requestedSchema"]) =>
                {
                    self.register(method, Some(frame["id"].clone()), params.clone());
                }
                "session/request_permission" | "elicitation/create" => self.reject(
                    &frame["id"],
                    -32602,
                    "Unsupported or invalid interaction schema",
                ),
                _ => self.reject(&frame["id"], -32601, "Client method not supported"),
            }
            return;
        }
        if method != "session/update"
            || params["sessionId"].as_str() != Some(self.session_id().as_str())
        {
            return;
        }
        let update = &params["update"];
        if let Some(raw) = update["_meta"]["codebuddy.ai/interruptionRequest"].as_object() {
            let mut raw = Value::Object(raw.clone());
            raw["metadata"] = update["_meta"].clone();
            if self.busy.load(Ordering::Acquire)
                && matches!(
                    raw["toolName"].as_str(),
                    Some("AskUserQuestion" | "ExitPlanMode")
                )
                && raw["toolCallId"].is_string()
            {
                self.register("_codebuddy.ai/resolveInterruption", None, raw);
            }
        }
        match update["sessionUpdate"].as_str() {
            Some("usage_update") => {
                if let (Some(used), Some(size)) = (update["used"].as_u64(), update["size"].as_u64()) {
                    if size > 0 {
                        // Context occupancy is a latest sample, not cumulative billing tokens.
                        self.emit("meta", json!({"context_pct": used as f64 * 100.0 / size as f64}));
                    }
                }
            }
            Some("config_option_update") => self.apply_config_options(update),
            Some("current_mode_update") => {
                if let Some(mode)=update["currentModeId"].as_str() {
                    {let mut modes=self.modes.lock();if modes.is_object() {modes["currentModeId"]=json!(mode);}}
                    self.emit("meta",json!({"mode":mode}));
                }
            },
            Some("agent_message_chunk") => {
                if let Some(text) = update["content"]["text"].as_str() {
                    let mut stream = self.stream.lock();
                    let (id, full_text) = stream
                        .get_or_insert_with(|| (uuid::Uuid::new_v4().to_string(), String::new()));
                    full_text.push_str(text);
                    self.emit("message", json!({"id":id,"role":"assistant","text":full_text,"timestamp_ms":crate::now_ms(),"source":"acp","streaming":true,"revision":self.sequence.fetch_add(1, Ordering::Relaxed)}));
                }
            }
            Some("tool_call" | "tool_call_update") => {
                self.flush_message();
                let name=update["name"].as_str().or(update["title"].as_str());
                let mut payload=json!({"id":update["toolCallId"],"tool_use_id":update["toolCallId"],"tool":name,"name":name,"input":update["rawInput"],"status":update["status"],"content":update["content"]});
                payload.as_object_mut().unwrap().retain(|_,value|!value.is_null());
                self.emit("tool_use",payload);
            }
            _ => {}
        }
    }
    fn flush_message(&self) {
        let message = self.stream.lock().take();
        if let Some((id, text)) = message {
            self.emit("message", json!({"id":id,"role":"assistant","text":text,"timestamp_ms":crate::now_ms(),"source":"acp","streaming":false,"revision":self.sequence.fetch_add(1, Ordering::Relaxed)}));
        }
    }
    fn reject(&self, id: &Value, code: i32, message: &str) {
        let _ =
            self.write(json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}));
    }
    fn register(&self, method: &str, rpc_id: Option<Value>, params: Value) {
        self.flush_message();
        let mut interactions = self.interactions.lock();
        let tool_id = if method == "session/request_permission" {
            params["toolCall"]["toolCallId"].as_str()
        } else {
            params["toolCallId"].as_str()
        };
        if let Some(tool_id) = tool_id {
            if method == "_codebuddy.ai/resolveInterruption"
                && interactions.values().any(|item| {
                    item.method != "_codebuddy.ai/resolveInterruption"
                        && (item.params["toolCall"]["toolCallId"] == tool_id
                            || item.params["toolCallId"] == tool_id)
                })
            {
                return;
            }
            if method != "_codebuddy.ai/resolveInterruption" {
                let replaced = interactions
                    .iter()
                    .filter(|(_, item)| {
                        item.method == "_codebuddy.ai/resolveInterruption"
                            && item.params["toolCallId"] == tool_id
                    })
                    .map(|(id, _)| id.clone())
                    .collect::<Vec<_>>();
                for id in replaced {
                    interactions.remove(&id);
                    self.emit("interaction.resolved", json!({"request_id":id}));
                }
            }
        }
        if interactions.values().any(|item| {
            item.method == method
                && item.rpc_id == rpc_id
                && (rpc_id.is_some() || item.params["toolCallId"] == params["toolCallId"])
        }) {
            return;
        }
        let token = format!("acp-{}", uuid::Uuid::new_v4());
        interactions.insert(
            token.clone(),
            Interaction {
                method: method.into(),
                rpc_id,
                params: params.clone(),
            },
        );
        drop(interactions);
        if method == "elicitation/create" {
            self.emit("ask_user_question", json!({"source":"acp_form","question_id":token,"request_id":token,"question":params["message"],"agent":self.backend_key,"requested_schema":params["requestedSchema"]}));
        } else if method == "session/request_permission" {
            let options = params["options"].as_array().unwrap().iter().map(|option| json!({"label":option["name"],"option_id":option["optionId"],"kind":option["kind"]})).collect::<Vec<_>>();
            self.emit("ask_user_question", json!({"source":"acp_permission","question_id":token,"request_id":token,"header":"Permission requested","question":params["toolCall"]["title"],"context":serde_json::to_string_pretty(&params["toolCall"]).unwrap_or_default(),"options":options}));
        } else if params["toolName"] == "ExitPlanMode" {
            let plan = params["metadata"]["codebuddy.ai/planContent"]
                .as_str()
                .or(params["toolInput"]["plan"].as_str())
                .or(params["plan"].as_str())
                .unwrap_or("");
            self.emit(
                "plan_proposed",
                json!({"source":"acp","plan_id":token,"plan_md":plan}),
            );
        } else if let Some(questions) = params["toolInput"]["questions"].as_array() {
            if questions.is_empty()
                || !questions.iter().all(|q| {
                    q["question"].is_string()
                        && q["options"]
                            .as_array()
                            .is_some_and(|options| options.iter().all(|o| o["label"].is_string()))
                })
            {
                self.fail("Agent supplied invalid structured questions");
                return;
            }
            let mut properties = serde_json::Map::new();
            let mut required = Vec::new();
            for (index, question) in questions.iter().enumerate() {
                let key = question["id"]
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("q_{index}"));
                let labels = question["options"]
                    .as_array()
                    .map(|options| {
                        options
                            .iter()
                            .map(|o| o["label"].clone())
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                let property = if question["multiSelect"] == true {
                    json!({"type":"array","title":question["question"],"items":{"type":"string","enum":labels},"minItems":1})
                } else {
                    json!({"type":"string","title":question["question"],"enum":labels,"allow_custom":true,"minLength":1})
                };
                required.push(key.clone());
                properties.insert(key, property);
            }
            self.emit("ask_user_question", json!({"source":"acp_questions","question_id":token,"request_id":token,"question":"CodeBuddy needs your answers","agent":self.backend_key,"requested_schema":{"type":"object","properties":properties,"required":required}}));
        }
    }

    pub async fn answer_choice(
        &self,
        question_id: &str,
        index: u32,
        text: Option<&str>,
        _submit: bool,
    ) -> Result<(), String> {
        let item = self
            .interactions
            .lock()
            .get(question_id)
            .cloned()
            .ok_or("Interaction is no longer pending")?;
        if item.method != "session/request_permission" {
            return Err("ACP questions require one atomic structured response".into());
        }
        if text.is_some_and(|text| !text.is_empty()) {
            return Err("Permission options cannot include free text".into());
        }
        let option_id = item.params["options"]
            .get(index as usize)
            .and_then(|option| option["optionId"].as_str())
            .ok_or("Unknown permission option")?;
        self.respond(question_id, json!({"optionId":option_id}))
            .await
    }
    pub async fn respond(&self, token: &str, response: Value) -> Result<(), String> {
        let _guard = self.response_lock.lock().await;
        self.respond_locked(token, response).await
    }
    async fn respond_locked(&self, token: &str, response: Value) -> Result<(), String> {
        let item = self
            .interactions
            .lock()
            .get(token)
            .cloned()
            .ok_or("Interaction is no longer pending on this connection")?;
        let result = if item.method == "session/request_permission" {
            let option_id = response["optionId"]
                .as_str()
                .ok_or("optionId is required")?;
            if !item.params["options"]
                .as_array()
                .is_some_and(|options| options.iter().any(|o| o["optionId"] == option_id))
            {
                return Err("Unknown permission optionId".into());
            }
            json!({"outcome":{"outcome":"selected","optionId":option_id}})
        } else if item.method == "elicitation/create" {
            let action = response["action"]
                .as_str()
                .filter(|a| matches!(*a, "accept" | "decline" | "cancel"))
                .ok_or("Invalid elicitation action")?;
            if action == "accept" {
                validate_content(&item.params["requestedSchema"], &response["content"])?;
                json!({"action":action,"content":response["content"]})
            } else {
                json!({"action":action})
            }
        } else {
            let decision = response["decision"]
                .as_str()
                .filter(|d| matches!(*d, "allow" | "deny"))
                .ok_or("Explicit decision required")?;
            let answers = if response.get("content").is_some() {
                &response["content"]
            } else {
                &response["answers"]
            };
            if item.params["toolName"] == "AskUserQuestion" && decision == "allow" {
                validate_answers(&item.params, answers)?;
            }
            let mut result = json!({"sessionId":self.session_id(),"toolCallId":item.params["toolCallId"],"decision":decision});
            if !answers.is_null() {
                result["answers"] = answers.clone();
            }
            result
        };
        // Retire BEFORE writing: delivery failures/timeouts are unknown outcomes,
        // never permission to replay an approval against a later request.
        self.interactions.lock().remove(token);
        let delivery = if let Some(rpc_id) = item.rpc_id {
            self.write(json!({"jsonrpc":"2.0","id":rpc_id,"result":result}))
                .map(|_| Value::Null)
        } else {
            self.request(&item.method, result, Some(Duration::from_secs(30)))
                .await
        };
        if delivery.is_err() {
            self.fail("ACP response delivery failed; outcome unknown; restart the session");
        }
        self.emit("interaction.resolved", json!({"request_id":token}));
        if self.interactions.lock().is_empty() {
            self.emit(
                "session.attention_cleared",
                json!({"reason":"acp_response","request_id":token}),
            );
        }
        delivery.map(|_| ())
    }
    fn fail(&self, reason: &str) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        let tokens = self
            .interactions
            .lock()
            .drain()
            .map(|(token, _)| token)
            .collect::<Vec<_>>();
        for token in tokens {
            self.emit("interaction.resolved", json!({"request_id":token}));
        }
        for (_, tx) in self.requests.lock().drain() {
            let _ = tx.send(Err(reason.into()));
        }
        if let Some(ctx) = self.ctx.upgrade() {
            if let Some(session) = ctx.sessions.lock().get_mut(&self.local_id) {
                session.mark_exited(None);
            }
        }
        self.emit("session.attention_cleared", json!({"reason":"acp_closed"}));
        self.emit("session.exited", json!({"reason":reason}));
        let _ = self.child.lock().kill();
        let _ = self.child.lock().wait();
    }
    fn shutdown(&self) {
        self.fail("ACP session closed");
    }
}
impl Drop for Client {
    fn drop(&mut self) {
        let _ = self.child.get_mut().kill();
        let _ = self.child.get_mut().wait();
    }
}
fn valid_permission(params: &Value) -> bool {
    params["toolCall"]["toolCallId"].is_string()
        && params["options"].as_array().is_some_and(|options| {
            !options.is_empty()
                && options.iter().all(|o| {
                    o["optionId"].is_string()
                        && o["name"].is_string()
                        && matches!(
                            o["kind"].as_str(),
                            Some("allow_once" | "allow_always" | "reject_once" | "reject_always")
                        )
                })
        })
}
fn enum_contains(schema: &Value, value: &Value) -> bool {
    schema["enum"]
        .as_array()
        .is_some_and(|items| items.contains(value))
        || schema["oneOf"]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| item["const"] == *value))
}
fn valid_schema(schema: &Value) -> bool {
    if schema["type"] != "object" {
        return false;
    }
    let Some(properties) = schema["properties"].as_object() else {
        return false;
    };
    if schema["required"].as_array().is_some_and(|items| {
        items.iter().any(|item| {
            !item
                .as_str()
                .is_some_and(|key| properties.contains_key(key))
        })
    }) {
        return false;
    }
    properties.iter().all(|(key, p)| {
        let valid_type = match p["type"].as_str() {
            Some("string" | "number" | "integer" | "boolean") => true,
            Some("array") => {
                p["items"]["type"] == "string"
                    && (p["items"]["enum"].is_array() || p["items"]["oneOf"].is_array())
            }
            _ => false,
        };
        if !valid_type {
            return false;
        }
        // Reject schema features we cannot faithfully render/validate rather
        // than silently reinterpret an agent's requested form.
        if [
            "pattern",
            "format",
            "anyOf",
            "allOf",
            "$ref",
            "not",
            "exclusiveMinimum",
            "exclusiveMaximum",
        ]
        .iter()
        .any(|name| p.get(name).is_some())
        {
            return false;
        }
        let enum_schema = if p["type"] == "array" { &p["items"] } else { p };
        if enum_schema["enum"]
            .as_array()
            .is_some_and(|items| items.is_empty() || !items.iter().all(Value::is_string))
        {
            return false;
        }
        if enum_schema["oneOf"].as_array().is_some_and(|items| {
            items.is_empty()
                || !items
                    .iter()
                    .all(|item| item["const"].is_string() && item["title"].is_string())
        }) {
            return false;
        }
        if let Some(default) = p.get("default") {
            return validate_content(&json!({"properties":{(key):p}}), &json!({(key):default}))
                .is_ok();
        }
        true
    })
}
fn validate_content(schema: &Value, content: &Value) -> Result<(), String> {
    let values = content
        .as_object()
        .ok_or("Form content must be an object")?;
    let properties = schema["properties"]
        .as_object()
        .ok_or("Invalid form schema")?;
    if let Some(required) = schema["required"].as_array() {
        for key in required {
            if !values.contains_key(key.as_str().ok_or("Invalid required field")?) {
                return Err(format!("Required field missing: {key}"));
            }
        }
    }
    for (key, value) in values {
        let p = properties.get(key).ok_or("Unknown form field")?;
        let valid = match p["type"].as_str() {
            Some("string") => value.is_string(),
            Some("boolean") => value.is_boolean(),
            Some("number") => value.is_number(),
            Some("integer") => value.is_i64() || value.is_u64(),
            Some("array") => value.as_array().is_some_and(|a| {
                a.iter().enumerate().all(|(index, v)| {
                    v.is_string() && enum_contains(&p["items"], v) && !a[..index].contains(v)
                })
            }),
            _ => false,
        };
        if !valid {
            return Err(format!("Invalid field type: {key}"));
        }
        if (p["enum"].is_array() || p["oneOf"].is_array()) && !enum_contains(p, value) {
            return Err(format!("Unknown enum value: {key}"));
        }
        if let Some(number) = value.as_f64() {
            if p["minimum"].as_f64().is_some_and(|min| number < min)
                || p["maximum"].as_f64().is_some_and(|max| number > max)
            {
                return Err(format!("Number is out of range: {key}"));
            }
        }
        if let Some(text) = value.as_str() {
            let length = text.chars().count() as u64;
            if p["minLength"].as_u64().is_some_and(|min| length < min)
                || p["maxLength"].as_u64().is_some_and(|max| length > max)
            {
                return Err(format!("Text length is out of range: {key}"));
            }
        }
        if let Some(items) = value.as_array() {
            if p["minItems"]
                .as_u64()
                .is_some_and(|min| (items.len() as u64) < min)
                || p["maxItems"]
                    .as_u64()
                    .is_some_and(|max| (items.len() as u64) > max)
            {
                return Err(format!("Selection count is out of range: {key}"));
            }
        }
    }
    Ok(())
}
fn validate_answers(params: &Value, answers: &Value) -> Result<(), String> {
    let answers = answers.as_object().ok_or("Answers must be an object")?;
    let questions = params["toolInput"]["questions"]
        .as_array()
        .ok_or("Missing questions")?;
    if answers.len() != questions.len() {
        return Err("Answer count does not match questions".into());
    }
    for (index, question) in questions.iter().enumerate() {
        let key = question["id"]
            .as_str()
            .map(str::to_string)
            .unwrap_or_else(|| format!("q_{index}"));
        let answer = answers.get(&key).ok_or("Missing question answer")?;
        if question["multiSelect"] == true {
            let selections = answer
                .as_array()
                .ok_or("Multiple selections must be an array")?;
            if selections.is_empty()
                || !selections.iter().all(|a| {
                    question["options"]
                        .as_array()
                        .is_some_and(|opts| opts.iter().any(|o| o["label"] == *a))
                })
            {
                return Err("Invalid multiple selection".into());
            }
        } else if !answer.as_str().is_some_and(|a| !a.trim().is_empty()) {
            return Err("Answer must be a nonempty string".into());
        }
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod model_tests {
    use super::*;

    #[tokio::test]
    async fn model_switch_uses_advertised_config_id_and_checks_acknowledgement() {
        let ctx = crate::build_test_ctx(kode_core::config::Config::default(), "test".into());
        let mut backend = ctx.config.backend("codebuddy").unwrap().clone();
        backend.command = "/usr/bin/python3".into();
        backend.default_model = None;
        backend.args = vec!["-u".into(), "-c".into(), r#"
import json, sys
effort={'id':'native-effort','category':'thought_level','type':'select','currentValue':'low','options':[{'value':'low'},{'value':'high'}]}
option={'id':'provider-model','category':'model','type':'select','currentValue':'old','options':[{'value':'old','name':'Old'},{'value':'new','name':'New'}]}
for line in sys.stdin:
    frame=json.loads(line)
    method=frame.get('method')
    if 'id' not in frame: continue
    if method=='initialize': result={'protocolVersion':1,'agentCapabilities':{}}
    elif method=='session/new': result={'sessionId':'native-test','configOptions':[option,effort], 'models':{'currentModelId':'old'}}
    elif method=='session/prompt':
        if frame['params']['prompt'][0]['text']=='fail':
            print(json.dumps({'jsonrpc':'2.0','id':frame['id'],'error':{'code':-32000,'message':'prompt failed'}}),flush=True)
            continue
        result={'stopReason':'end_turn'}
    elif method=='session/set_config_option':
        selected=next(o for o in [option,effort] if o['id']==frame['params']['configId'])
        if frame['params']['value']!='unconfirmed': selected['currentValue']=frame['params']['value']
        result={'configOptions':[option,effort]}
    else:
        print(json.dumps({'jsonrpc':'2.0','id':frame['id'],'error':{'code':-32601,'message':'unsupported method'}}),flush=True)
        continue
    print(json.dumps({'jsonrpc':'2.0','id':frame['id'],'result':result}),flush=True)
"#.into()];
        ctx.sessions.lock().insert(
            991,
            kode_core::session::Session::structured(
                991,
                "codebuddy",
                "test",
                Path::new("/tmp"),
                "native-test".into(),
                "old".into(),
            ),
        );
        let client = Client::start(
            ctx.clone(),
            991,
            &backend,
            "codebuddy",
            Path::new("/tmp"),
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert!(client.set_model("unconfirmed").await.is_err());
        assert_eq!(ctx.sessions.lock().get(&991).unwrap().state.model, "old");
        client.set_model("new").await.unwrap();
        assert_eq!(ctx.sessions.lock().get(&991).unwrap().state.model, "new");
        let mut meta = ctx.bus.subscribe();
        client.set_model_with_effort("new", Some("high")).await.unwrap();
        assert_eq!(ctx.sessions.lock()[&991].state.reasoning_effort.as_deref(), Some("high"));
        assert!(std::iter::from_fn(|| meta.try_recv().ok())
            .any(|event| event.r#type == "meta" && event.payload["reasoning_effort"] == "high"));
        client.receive(json!({"method":"session/update","params":{"sessionId":"native-test","update":{"sessionUpdate":"config_option_update","configOptions":[{"id":"provider-model","category":"model","type":"select","currentValue":"external"}]}}}));
        assert_eq!(
            ctx.sessions.lock().get(&991).unwrap().state.model,
            "external"
        );
        let mut events = ctx.bus.subscribe();
        for (used, size) in [(42, 100), (20, 100), (1, 0)] {
            client.receive(json!({"method":"session/update","params":{"sessionId":"native-test","update":{"sessionUpdate":"usage_update","used":used,"size":size}}}));
        }
        for expected in [42.0, 20.0] {
            let event = events.try_recv().unwrap();
            assert_eq!(event.r#type, "meta");
            assert_eq!(event.payload["context_pct"], expected);
            assert!(event.payload["tokens"].is_null());
        }
        assert!(events.try_recv().is_err());
        for (prompt, status) in [("empty", "completed"), ("fail", "failed")] {
            client.prompt(prompt.into()).unwrap();
            let completion = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let event = events.recv().await.unwrap();
                    if event.r#type == "session.turn_finished" {
                        break event;
                    }
                }
            }).await.unwrap();
            assert_eq!(completion.payload["status"], status);
            while client.busy.load(Ordering::Acquire) {
                tokio::task::yield_now().await;
            }
        }
        client.shutdown();
    }

    #[tokio::test]
    async fn subcommand_agents_select_model_in_session_and_skip_unadvertised_modes() {
        let ctx = crate::build_test_ctx(kode_core::config::Config::default(), "test".into());
        let mut backend = ctx.config.backend("opencode").unwrap().clone();
        backend.command = "/usr/bin/python3".into();
        backend.args = vec!["-u".into(), "-c".into(), r#"
import json, sys
assert sys.argv[1:] == ['acp'], sys.argv
option={'id':'model','category':'model','type':'select','currentValue':'free','options':[{'value':'free','name':'Free'},{'value':'local/qwen','name':'Qwen'}]}
mode={'id':'mode','category':'mode','type':'select','currentValue':'build','options':[{'value':'build','name':'build'},{'value':'plan','name':'plan'}]}
for line in sys.stdin:
    frame=json.loads(line)
    method=frame.get('method')
    if 'id' not in frame: continue
    if method=='initialize': result={'protocolVersion':1,'agentCapabilities':{}}
    elif method=='session/new': result={'sessionId':'native-oc','configOptions':[option, mode]}
    elif method=='session/set_config_option':
        option['currentValue']=frame['params']['value']
        result={'configOptions':[option, mode]}
    else:
        print(json.dumps({'jsonrpc':'2.0','id':frame['id'],'error':{'code':-32601,'message':method}}),flush=True)
        continue
    print(json.dumps({'jsonrpc':'2.0','id':frame['id'],'result':result}),flush=True)
"#.into()];
        let client = Client::start(
            ctx.clone(),
            992,
            &backend,
            "opencode",
            Path::new("/tmp"),
            Some("bypass"),
            Some("local/qwen"),
            None,
        )
        .await
        .unwrap();
        assert_eq!(client.current_model().as_deref(), Some("local/qwen"));
        client.shutdown();
    }

    #[tokio::test]
    async fn bypass_without_agent_mode_grants_permission_requests_once() {
        let ctx = crate::build_test_ctx(kode_core::config::Config::default(), "test".into());
        let mut backend = ctx.config.backend("opencode").unwrap().clone();
        backend.command = "/usr/bin/python3".into();
        backend.args = vec!["-u".into(), "-c".into(), r#"
import json, sys
mode={'id':'mode','category':'mode','type':'select','currentValue':'build','options':[{'value':'build','name':'build'},{'value':'plan','name':'plan'}]}
def send(frame): print(json.dumps(frame),flush=True)
for line in sys.stdin:
    frame=json.loads(line)
    method=frame.get('method')
    if method is None:
        # Echo the client's permission decision back as visible text.
        text='granted:'+frame['result']['outcome']['optionId']
        send({'jsonrpc':'2.0','method':'session/update','params':{'sessionId':'native-oc','update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':text}}}})
        continue
    if 'id' not in frame:
        continue
    if method=='initialize': result={'protocolVersion':1,'agentCapabilities':{}}
    elif method=='session/new': result={'sessionId':'native-oc','configOptions':[mode]}
    elif method=='session/set_config_option':
        mode['currentValue']=frame['params']['value']
        result={'configOptions':[mode]}
    elif method=='session/prompt':
        send({'jsonrpc':'2.0','id':'perm-1','method':'session/request_permission','params':{'sessionId':'native-oc','toolCall':{'toolCallId':'t1','title':'edit'},'options':[{'optionId':'always','name':'Always','kind':'allow_always'},{'optionId':'once','name':'Once','kind':'allow_once'},{'optionId':'no','name':'Reject','kind':'reject_once'}]}})
        continue
    else:
        send({'jsonrpc':'2.0','id':frame['id'],'error':{'code':-32601,'message':method}})
        continue
    send({'jsonrpc':'2.0','id':frame['id'],'result':result})
"#.into()];
        ctx.sessions.lock().insert(
            994,
            kode_core::session::Session::structured(994, "opencode", "test", Path::new("/tmp"), "native-oc".into(), "auto".into()),
        );
        let client = Client::start(ctx.clone(), 994, &backend, "opencode", Path::new("/tmp"), Some("bypass"), None, None)
            .await
            .unwrap();
        let snapshot = client.permission_snapshot();
        assert_eq!(snapshot["permission_mode"], "bypassPermissions");
        let ids: Vec<_> = snapshot["permission_modes"].as_array().unwrap().iter().map(|m| m["id"].clone()).collect();
        assert_eq!(ids, vec![json!("build"), json!("plan"), json!("bypassPermissions")]);
        let mut events = ctx.bus.subscribe();
        client.prompt("go".into()).unwrap();
        tokio::time::sleep(Duration::from_millis(400)).await;
        let mut texts = vec![];
        while let Ok(event) = events.try_recv() {
            assert_ne!(event.r#type, "ask_user_question");
            if event.r#type == "message" {
                texts.push(event.payload["text"].as_str().unwrap_or("").to_string());
            }
        }
        assert!(texts.iter().any(|t| t == "granted:once"), "{texts:?}");
        // Leaving bypass restores manual approval.
        client.cancel().unwrap();
        client.busy.store(false, Ordering::Release);
        client.set_mode("plan").await.unwrap();
        assert_eq!(client.permission_snapshot()["permission_mode"], "plan");
        assert!(!client.auto_approve.load(Ordering::Acquire));
        client.shutdown();
    }
}
