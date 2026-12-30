//! Session-scoped STDIO access for GUI-launched CLIs. The owner credential is
//! used only to bootstrap a scoped token and never appears in a tool response.
use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::{path::PathBuf, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

mod pages;
mod rollout;
use kode_memory::runtime_context as runtime;

struct Client {
    http: reqwest::Client,
    origin: String,
    token: String,
    catalog: Option<(std::time::Instant, Vec<Value>)>,
}
impl Client {
    async fn call(&self, path: &str, body: Option<Value>) -> Result<Value> {
        let url = format!("{}/api/v1/messaging/{path}", self.origin);
        let request = if let Some(body) = body {
            self.http.post(url).json(&body)
        } else {
            self.http.get(url)
        };
        let response = request.bearer_auth(&self.token).send().await?;
        let status = response.status();
        if status == reqwest::StatusCode::UNAUTHORIZED {
            response.error_for_status_ref()?;
        }
        let value: Value = response.json().await?;
        if !status.is_success() {
            bail!(
                "{}",
                value["error"]
                    .as_str()
                    .unwrap_or("Kode backend unavailable")
            )
        };
        Ok(value)
    }
    fn client(origin: String, token: String) -> Result<Self> {
        let origin = origin.trim_end_matches('/').to_owned();
        let url = url::Url::parse(&origin)?;
        let loopback = match url.host() {
            Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
            Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
            Some(url::Host::Domain(domain)) => domain == "localhost",
            None => false,
        };
        if url.scheme() != "http" || !loopback || url.username() != ""
            || url.password().is_some() || url.query().is_some() || url.fragment().is_some()
            || url.path() != "/"
        {
            bail!("Shared session MCP requires an authenticated loopback backend");
        }
        Ok(Self {
            http: reqwest::Client::builder()
                .no_proxy()
                .tls_built_in_root_certs(false)
                .timeout(Duration::from_secs(35))
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
            origin,
            catalog: None,
            token,
        })
    }

    async fn owner() -> Result<Self> {
        let path = std::env::var_os("KODE_WORKBENCH_CONNECTION")
            .map(PathBuf::from)
            .or_else(|| dirs::config_dir().map(|p| p.join("kode/workbench-connection.json")))
            .context("Kode backend connection unavailable")?;
        let connection: Value = serde_json::from_slice(&tokio::fs::read(path).await?)?;
        let origin = connection["url"].as_str().context("Missing backend URL")?;
        let owner = tokio::fs::read_to_string(
            connection["token_file"].as_str().context("Missing backend credential file")?,
        ).await?;
        Self::client(origin.into(), owner.trim().into())
    }
    async fn bootstrap() -> Result<Self> {
        let mut client = if let Ok(origin) = std::env::var("KODE_SESSION_MCP_ORIGIN") {
            let token = crate::saved_bridge_token(&crate::state_path()?)
                .context("Missing headless bridge credential")?;
            Self::client(origin, token)?
        } else {
            Self::owner().await?
        };
        let native_id: u64 = std::env::var("KODE_SESSION_ID")?.parse()?;
        let process_id: u64 = std::env::var("KODE_GUI_PROCESS_ID")?.parse()?;
        let mut last = None;
        for _ in 0..40 {
            match client
                .call(
                    "native/resolve",
                    Some(json!({"native_id":native_id,"process_id":process_id})),
                )
                .await
            {
                Ok(value) => {
                    client.token = value["token"]
                        .as_str()
                        .context("Missing session credential")?
                        .into();
                    client.call("self", None).await?;
                    return Ok(client);
                }
                Err(error) if transport(&error) => return Err(error),
                Err(error) => last = Some(error),
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        Err(last.context("GUI session did not register")?)
    }
    async fn tools(&mut self) -> Result<Vec<Value>> {
        if let Some((at, tools)) = &self.catalog {
            if at.elapsed() < Duration::from_secs(30) {
                return Ok(tools.clone());
            }
        }
        let (settings, capabilities, extensions, sessions) = tokio::join!(
            self.call("integrations?delegation=false", None),
            self.call("node", None),
            self.call("extensions/tools", None),
            self.call("session-tools", None),
        );
        let (settings, capabilities) = (settings?, capabilities?);
        let contributed = extension_tools(extensions.unwrap_or_default());
        // Bridge owns orchestration schemas for both HTTP and STDIO clients,
        // including the optional Git checkout fields on bot_workspaces_propose.
        let orchestration: Vec<Value> = if settings["messaging_enabled"] == true {
            sessions
                .map(|value| value["tools"].as_array().cloned().unwrap_or_default())
                .unwrap_or_default()
                .into_iter()
                .map(|tool| json!({"name":tool["name"],"description":tool["description"],"inputSchema":tool["inputSchema"],"x-kode-session-tool":true}))
                .collect()
        } else {
            vec![]
        };
        let memory_enabled = settings["memoryConfig"]["enabled"].as_bool()
            .unwrap_or(settings["memory_enabled"] == true);
        let builtin: Vec<Value> = tool_definitions(capabilities["message_titles"] == true, capabilities["queued_messages"] == true)
            .into_iter()
            .filter(|tool| {
                if matches!(tool["name"].as_str(), Some("kode_sessions_cancel_input" | "kode_sessions_cancellation_status")) && capabilities["input_cancellation"] != true { return false; }
                if tool["name"] == "kode_sessions_archive" && capabilities["session_archive"] != true { return false; }

                if tool["name"]
                    .as_str()
                    .unwrap_or_default()
                    .starts_with("memory_")
                {
                    memory_enabled
                } else {
                    settings["messaging_enabled"] == true
                }
            })
            .collect();
        let tools: Vec<_> = builtin.into_iter().chain(orchestration).chain(contributed).collect();
        self.catalog = Some((std::time::Instant::now(), tools.clone()));
        Ok(tools)
    }
    async fn execute(&mut self, name: &str, args: Value) -> Result<Value> {
        let tools = self.tools().await?;
        let Some(tool) = tools.iter().find(|tool| tool["name"] == name) else {
            bail!("This capability is disabled in Kode settings")
        };
        if tool["x-kode-session-tool"] == true {
            return self
                .call("session-tools/call", Some(json!({"name":name,"arguments":args})))
                .await;
        }
        if tool["x-kode-extension"] == true {
            let result = self.call("extensions/tools/call", Some(json!({"name":name,"arguments":args}))).await?;
            let text = result["text"].as_str().unwrap_or_default().to_owned();
            if result["is_error"] == true {
                bail!("{text}")
            }
            // Extension results are already text for the model.
            return Ok(Value::String(text));
        }
        if name.starts_with("memory_") {
            return self
                .call("memory/tool", Some(json!({"name":name,"arguments":args})))
                .await;
        }
        match name {
            "kode_sessions_list"=>{
                let catalog = self.call("session-tools/catalog", None).await.ok();
                if args["view"].as_str() == Some("catalog") {
                    let catalog = catalog.ok_or_else(|| anyhow::anyhow!("Session catalog unavailable"))?;
                    let mut result = json!({});
                    for key in ["hosts","workspaces","agentConfigurations","bots","delegationRoles","delegationRolesError","delegationTrigger","sessionNaming","delegationEnabled","delegationAutoScope","delegationAutoTrigger","botId","memoryConfig","taskBoard"] {
                        if !catalog[key].is_null() { result[key] = catalog[key].clone(); }
                    }
                    return Ok(result);
                }
                let endpoint = if args["include_archived"] == true { "sessions?include_archived=true" } else { "sessions" };
                let mut result = self.call(endpoint, None).await?;
                if let Some(query)=args["query"].as_str().map(|q|q.trim().to_lowercase()).filter(|q|!q.is_empty()){
                    if let Some(rows)=result["sessions"].as_array_mut(){rows.retain(|row|format!("{} {}",row["title"].as_str().unwrap_or_default(),row["address"]).to_lowercase().contains(&query));}
                }
                if let Some(catalog) = catalog {
                    for key in ["workspaces","agentConfigurations","bots","sessionNaming","delegationRoles","delegationRolesError","delegationTrigger","delegationEnabled","delegationAutoScope","delegationAutoTrigger","botId","memoryConfig","taskBoard"] {
                        if !catalog[key].is_null() { result[key]=catalog[key].clone(); }
                    }
                }
                Ok(result)
            },
            "kode_sessions_send" => {
                let mut body = json!({
                    "target":{"node_id":args["node_id"],"session_id":args["session_id"]},
                    "content":args["content"],"idempotency_key":args["idempotency_key"],"in_reply_to":args["in_reply_to"]
                });
                if let Some(chain) = args.get("delegation_chain") { body["delegation_chain"] = chain.clone(); }
                if let Some(images) = args.get("images") { body["images"] = images.clone(); }
                if let Some(interrupt) = args.get("interrupt") { body["interrupt"] = interrupt.clone(); }
                if let Some(title) = args.get("title").filter(|_| tool["inputSchema"]["properties"].get("title").is_some()) {
                    body["title"] = title.clone();
                }
                self.call("messages", Some(body)).await
            },
            "kode_sessions_archive" => self.call("session-archive", Some(json!({
                "node_id":args["node_id"],"session_id":args["session_id"]
            }))).await,
            "kode_sessions_delivery_status"|"kode_sessions_cancel_input"|"kode_sessions_cancellation_status"=>{
                let id=args["message_id"].as_str().ok_or_else(||anyhow::anyhow!("Message ID required"))?;
                if !crate::messaging::model::valid_id(id) { bail!("Invalid message ID") }
                let suffix=if name=="kode_sessions_delivery_status"{"delivery"}else{"cancellation"};
                let body=if name=="kode_sessions_cancel_input"{Some(json!({}))}else{None};
                self.call(&format!("messages/{id}/{suffix}"),body).await
            },
            "kode_sessions_message_read"=>{
                let id=args["message_id"].as_str().ok_or_else(||anyhow::anyhow!("Message ID required"))?;
                if !crate::messaging::model::valid_id(id) { bail!("Invalid message ID") }
                let offset=if args["offset"].is_null(){0}else{args["offset"].as_u64().ok_or_else(||anyhow::anyhow!("Offset must be a nonnegative code-point index"))?};
                pages::message(self.call(&format!("messages/{id}"),None).await?,offset)
            },
            "kode_sessions_read"|"kode_sessions_wait"=>{
                let after = args["after"].as_u64().unwrap_or(0);
                let wait = if name == "kode_sessions_wait" {
                    args["timeout_seconds"].as_u64().unwrap_or(15).clamp(1, 30)
                } else {
                    0
                };
                let wait_ms = wait * 1000;
                let result = self
                    .call(&format!("events?after={after}&wait={wait}&wait_ms={wait_ms}"), None)
                    .await?;
                let mut page = pages::events(result, after)?;
                if wait > 0 && page["events"].as_array().is_some_and(Vec::is_empty) {
                    page["timed_out"] = json!(true);
                }
                Ok(page)
            },
            _=>bail!("Unknown session tool"),
        }
    }
}

fn extension_tools(manifest: Value) -> Vec<Value> {
    manifest["tools"].as_array().into_iter().flatten()
        // The native proposal schema owns this name in the aggregate catalog.
        .filter(|tool| tool["name"] != "memory_propose")
        .map(|tool| json!({"name":tool["name"],"description":tool["description"],"inputSchema":tool["inputSchema"],"x-kode-extension":true}))
        .collect()
}

fn definition(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({"name":name,"description":description,"inputSchema":{"type":"object","additionalProperties":false,"properties":properties,"required":required}})
}
fn tool_definitions(message_titles: bool, queued_messages: bool) -> Vec<Value> {
    let mut send_properties = json!({
        "node_id":{"type":"string"},"session_id":{"type":"string"},"content":{"type":"string"},
        "idempotency_key":{"type":"string"},"in_reply_to":{"type":"string"},
        "delegation_chain":{"type":"array","items":{"type":"string"}},
        "images":{"type":"array","items":{"type":"string"},"description":"Local image paths relative to the sending session workspace."}
    });
    let mut send_description = "Send a request or reply to another conversation. Delivery is not task completion. For long tasks, ask the peer to send the result and end your turn when your own work is done. Its reply wakes your idle session. Reuse idempotency_key only for a retry; reply with in_reply_to. Start the final reply with “状态：完成” or “Status: complete” only when the requested work is finished.".to_owned();
    if queued_messages {
        send_properties["interrupt"] = json!({"type":"boolean","description":"Set false to queue until the recipient finishes its current turn. Defaults to true."});
    }
    if message_titles {
        send_description.push_str(" Write a concise title and put the description in content.");
        send_properties["title"] = json!({
            "type":"string","minLength":1,"maxLength":crate::messaging::model::MAX_TITLE_CHARS,
            "description":"Write a concise, single-line subject for the request or reply. Put the details in content."
        });
    }
    let mut tools = vec![
    definition("kode_sessions_list","Find local and SSH conversations by name, plus workspaces, enabled agents, available bots, delegationRoles, and the current delegationTrigger and sessionNaming rules for kode_sessions_create. Archived sessions are excluded by default. Pass include_archived=true to include them or view='catalog' to fetch only catalog metadata. Inspect matches before sending; never guess addresses.",json!({"query":{"type":"string"},"include_archived":{"type":"boolean","default":false},"view":{"type":"string","enum":["full","catalog"]}}),&[]),
    definition("kode_sessions_send",&send_description,send_properties,&["node_id","session_id","content","idempotency_key"]),
    definition("kode_sessions_archive","Archive an idle conversation and keep its history. Use only when the user asks. Use its exact address from kode_sessions_list. Cannot archive yourself or stop active work.",json!({"node_id":{"type":"string"},"session_id":{"type":"string"}}),&["node_id","session_id"]),
    definition("kode_sessions_message_read","Read authenticated full-message pages. Offset counts Unicode code points; follow next until null. A preview is not proof of consumption.",json!({"message_id":{"type":"string"},"offset":{"type":"integer","minimum":0}}),&["message_id"]),
    definition("kode_sessions_delivery_status","Read persisted input delivery evidence. Queued is not consumed; consumed is not task completion.",json!({"message_id":{"type":"string"}}),&["message_id"]),
    definition("kode_sessions_cancel_input","Request cancellation of your own message. Queue removal is not proof of stopping execution; the result may remain cancel_unconfirmed.",json!({"message_id":{"type":"string"}}),&["message_id"]),
    definition("kode_sessions_cancellation_status","Read the persisted cancellation result. A stop request does not prove termination.",json!({"message_id":{"type":"string"}}),&["message_id"]),
    definition("kode_sessions_read","Read bounded message and receipt previews. Follow cursor until empty. Use the continuation tool for truncated content.",json!({"after":{"type":"integer","minimum":0}}),&[]),
    definition("kode_sessions_wait","Wait once for an imminent message or receipt (1–30 seconds, default 15). For longer work, ask the peer to send the result, continue independent work, then end your turn. The incoming reply wakes an idle Kode session. Avoid repeated waits, including scripted polling loops.",json!({"after":{"type":"integer","minimum":0},"timeout_seconds":{"type":"integer","minimum":1,"maximum":30}}),&["after"]),
    ];
    tools.extend(kode_memory::mcp_server::localized_tool_specs());
    tools
}

fn transport(error: &anyhow::Error) -> bool {
    error.downcast_ref::<reqwest::Error>().is_some_and(|e|
        e.is_connect() || e.status() == Some(reqwest::StatusCode::UNAUTHORIZED))
}

async fn dispatch(slot: &mut Option<Client>, method: &str, name: &str, args: &Value) -> Result<Value> {
    let mut retry = slot.is_some();
    loop {
        let result = async {
            if slot.is_none() { *slot = Some(Client::bootstrap().await?); }
            let client = slot.as_mut().context("Session unavailable")?;
            match method {
                "tools/list" => {
                    client.catalog = None;
                    let mut tools = client.tools().await?;
                    for tool in &mut tools {
                        if let Some(map) = tool.as_object_mut() {
                            map.remove("x-kode-extension");
                            map.remove("x-kode-session-tool");
                        }
                    }
                    Ok(json!({"tools":tools}))
                }
                "tools/call" => client.execute(name, args.clone()).await,
                _ => bail!("Method not found"),
            }
        }.await;
        let Err(error) = result else { return result };
        let missing = slot.is_none() && error.downcast_ref::<std::io::Error>()
            .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound);
        if !transport(&error) && !missing {
            if let Some(client) = slot { client.catalog = None; }
            return Err(error);
        }
        *slot = None;
        if retry { retry = false; continue; }
        // Never replay an ambiguous POST or bypass an explicit denial.
        if !missing && !error.downcast_ref::<reqwest::Error>().is_some_and(|e| e.is_connect()) {
            return Err(error);
        }
        if std::env::var("KODE_MEMORY_ENABLED").as_deref() != Ok("1")
            || !kode_memory::runtime_context::offline_enabled() { return Err(error); }
        if method == "tools/list" {
            return Ok(json!({"tools":kode_memory::mcp_server::localized_tool_specs()}));
        }
        let specs = kode_memory::mcp_server::tool_specs();
        if method != "tools/call" || !specs.iter().any(|t| t["name"] == name) { return Err(error); }
        kode_memory::runtime_context::event("mcp_transport_fallback", json!({}));
        return kode_memory::mcp_server::offline_tool(name, args).await;
    }
}

pub(crate) fn headless_origin(ctx: &crate::Ctx) -> Option<String> {
    let addr = (*ctx.listen_addr.lock())?;
    let ip = if addr.is_ipv4() {
        std::net::Ipv4Addr::LOCALHOST.into()
    } else {
        std::net::Ipv6Addr::LOCALHOST.into()
    };
    Some(format!("http://{}", std::net::SocketAddr::new(ip, addr.port())))
}

pub(crate) fn session_mcp_command() -> Option<(PathBuf, Vec<&'static str>)> {
    if let Ok(binary) = std::env::current_exe() {
        if binary.file_stem().is_some_and(|name| name == "kode") {
            return Some((binary, vec!["--kode-session-mcp"]));
        }
    }
    let root = runtime::runtime_dir()?;
    let (name, args) = if cfg!(windows) {
        ("shared-session-mcp.exe", vec!["--kode-session-mcp"])
    } else {
        ("shared-session-mcp", Vec::new())
    };
    let launcher = root.join(name);
    launcher.is_file().then_some((launcher, args))
}

pub async fn run() -> Result<()> {
    let active = kode_memory::runtime_context::is_active(None)
        && std::env::var_os("KODE_GUI_PROCESS_ID").is_some();
    let backend = std::env::var("KODE_BACKEND_KEY").unwrap_or_default();
    let enrolled = active && runtime::shared_defaults().contains(&backend);
    let shadow = active && runtime::shadow_enabled(&backend);
    let mut window = rollout::Window::default();
    let mut client = None;
    let mut reader = BufReader::new(tokio::io::stdin()).lines();
    let mut writer = tokio::io::stdout();
    while let Some(line) = reader.next_line().await? {
        if line.len() > 128 * 1024 {
            continue;
        }
        let request: Value = match serde_json::from_str(&line) {
            Ok(value) => value,
            Err(_) => continue,
        };
        let Some(id) = request.get("id") else {
            continue;
        };
        let method = request["method"].as_str().unwrap_or_default();
        let response=async {
            if method=="initialize" {return Ok(json!({"protocolVersion":request["params"]["protocolVersion"].as_str().unwrap_or("2024-11-05"),"capabilities":{"tools":{}},"serverInfo":{"name":"kode-shared-services","version":env!("CARGO_PKG_VERSION")}}))}
            if method=="ping" {return Ok(json!({}))}
            if !active {return if method=="tools/list"{Ok(json!({"tools":[]}))}else{bail!("Session tools require a Kode-owned session")}}
            let name = request["params"]["name"].as_str().unwrap_or_default();
            let args = &request["params"]["arguments"];
            let started = std::time::Instant::now();
            let memory = method == "tools/call" && name.starts_with("memory_");
            let local = memory && !runtime::uses_shared_services(&backend);
            let result = if local {
                if std::env::var("KODE_MEMORY_ENABLED").as_deref() != Ok("1")
                    || !kode_memory::mcp_server::tool_specs().iter().any(|t| t["name"] == name) {
                    bail!("Memory disabled for this session")
                }
                kode_memory::mcp_server::offline_tool(name, args).await
            } else {
                dispatch(&mut client, method, name, args).await
            };
            let elapsed = started.elapsed();
            if memory && !local {
                if enrolled { window.record(&backend, elapsed, client.is_none() && result.is_ok(), &result); }
                if shadow && name == "memory_search" && client.is_some() {
                    if let Ok(value) = &result { rollout::shadow(args.clone(), value.clone()).await; }
                }
            }
            if method == "tools/list" { return result; }
            if method=="tools/call"{
                kode_memory::runtime_context::event("mcp_rtt_ms",json!({"ms":elapsed.as_millis()}));
                return Ok(match result{Ok(value)=>json!({"content":[{"type":"text","text":match value { Value::String(text)=>text, value=>value.to_string() }}]}),Err(error)=>json!({"isError":true,"content":[{"type":"text","text":error.to_string()}]})})
            }
            bail!("Method not found")
        }.await;
        let response = match response {
            Ok::<Value, anyhow::Error>(result) => json!({"jsonrpc":"2.0","id":id,"result":result}),
            Err(error) => {
                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":error.to_string()}})
            }
        };
        writer.write_all(format!("{response}\n").as_bytes()).await?;
        writer.flush().await?;
    }
    Ok(())
}

#[derive(Default)]
pub(crate) struct LaunchMemory {
    pub enabled: bool,
    pub auto_recall: bool,
}

/// Older engine launchers have one flag for prompt injection and standalone
/// hooks. Manual session MCP tools independently read the live enabled flag.
pub async fn reserve_gui_session(
    id: u64,
    backend_key: &str,
    cwd: &std::path::Path,
    model: Option<&str>,
    resume_session_uuid: Option<&str>,
) -> Result<bool> {
    Ok(reserve_gui_session_with_policy(id, backend_key, cwd, model, resume_session_uuid).await?.auto_recall)
}

/// Reserve the GUI identity before a CLI initializes its MCP servers. The live
/// publisher later updates this same row instead of allocating another session.
pub(crate) async fn reserve_gui_session_with_policy(
    id: u64,
    backend_key: &str,
    cwd: &std::path::Path,
    model: Option<&str>,
    resume_session_uuid: Option<&str>,
) -> Result<LaunchMemory> {
    let client = Client::owner().await?;
    let pid = std::process::id();
    let legacy_key = format!("gui:{pid}:{id}");
    // A restored tab already has a CLI thread; reserve its stable row so the
    // publisher does not allocate a second public id for the same tab.
    let stable = resume_session_uuid
        .and_then(|uuid| crate::runtime::stable_gui_key(backend_key, uuid));
    let session_id = stable.as_deref().unwrap_or(legacy_key.as_str());
    let aliases: Vec<&str> = stable
        .as_ref()
        .map(|_| vec![legacy_key.as_str()])
        .unwrap_or_default();
    let publication = json!({"runtime":"gui","boot_id":format!("gui-{pid}"),"sessions":[{"session_id":session_id,"aliases":aliases,"dto":{"native_runtime_id":id,"native_process_id":pid,"reserved_at":crate::now_ms(),"backend_key":backend_key,"title":"New conversation","model":model.unwrap_or(""),"status":"starting","cwd":cwd.to_string_lossy(),"tokens":{"total":0,"input":0,"output":0,"cached":0}},"events":[]}]});
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    let published = loop {
        match client.call("runtime/publish", Some(publication.clone())).await {
            Ok(result) => break result,
            Err(error) if error.to_string().contains("Another Host already owns this runtime")
                && tokio::time::Instant::now() < deadline => {
                // After an abrupt GUI exit the old lease can remain valid for
                // 15 seconds. Wait before spawning, preserving single ownership.
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            Err(error) => return Err(error),
        }
    };
    // Read the shared policy on new launches, including the standalone MCP
    // fallback. A transient settings failure must not block the CLI or expose
    // a previously disabled memory vault.
    let Some(public_id) = published["sessions"][0]["id"].as_u64() else {
        return Ok(LaunchMemory::default());
    };
    let path = format!("integrations?delegation=false&caller_session=kode:runtime:gui:{public_id}");
    let enabled = tokio::time::timeout(
        Duration::from_secs(3), client.call(&path, None)
    ).await;
    match enabled {
        Ok(Ok(settings)) => {
            let enabled = settings["memory_enabled"] == true;
            Ok(LaunchMemory {
                enabled,
                auto_recall: enabled && settings["memoryConfig"]["autoRecall"] != false,
            })
        }
        Ok(Err(error)) => Err(error.context("Could not read session memory policy")),
        Err(_) => bail!("Workbench busy while reading memory policy. Retry launch."),
    }
}

#[cfg(test)]
mod transport_tests {
    use super::*;

    #[tokio::test]
    async fn idle_session_wait_sends_one_http_request() {
        use axum::{extract::{Query, State}, routing::get, Json, Router};
        use std::{collections::HashMap, sync::{Arc, atomic::{AtomicUsize, Ordering}}};

        async fn events(
            State(requests): State<Arc<AtomicUsize>>,
            Query(query): Query<HashMap<String, u64>>,
        ) -> Json<Value> {
            requests.fetch_add(1, Ordering::Relaxed);
            assert_eq!(query["wait_ms"], 2_000);
            tokio::time::sleep(Duration::from_millis(query["wait_ms"])).await;
            Json(json!({"events": [], "cursor": 7, "latest_seq": 7}))
        }

        let requests = Arc::new(AtomicUsize::new(0));
        let router = Router::new().route("/api/v1/messaging/events", get(events))
            .with_state(requests.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let mut client = Client {
            http: reqwest::Client::new(),
            origin,
            token: "fixture".into(),
            catalog: Some((std::time::Instant::now(), vec![json!({"name": "kode_sessions_wait"})])),
        };
        let result = client.execute("kode_sessions_wait", json!({"after": 7, "timeout_seconds": 2})).await.unwrap();
        assert!(result["events"].as_array().unwrap().is_empty());
        assert_eq!(result["timed_out"], true);
        assert_eq!(requests.load(Ordering::Relaxed), 1);
        server.abort();
    }

    #[test]
    fn extension_catalog_reserves_only_the_exact_memory_propose_name() {
        let contributed = extension_tools(json!({"tools":[
            {"name":"memory_propose","inputSchema":{"properties":{"body":{"type":"string"}}}},
            {"name":"memory_propose_preview","description":"Preview","inputSchema":{"type":"object"}}
        ]}));
        assert_eq!(contributed.len(), 1);
        assert_eq!(contributed[0]["name"], "memory_propose_preview");
        assert_eq!(contributed[0]["x-kode-extension"], true);
        let builtin = tool_definitions(true, true).into_iter()
            .find(|tool| tool["name"] == "memory_propose").unwrap();
        assert_eq!(builtin["inputSchema"]["required"], json!(["rule", "why"]));
    }

    #[tokio::test]
    async fn catalog_expires_after_thirty_seconds_and_list_invalidates() {
        let mut client = Client {
            http: reqwest::Client::new(),
            origin: "invalid".into(),
            token: String::new(),
            catalog: Some((std::time::Instant::now(), vec![json!({"name":"fixture"})])),
        };
        assert_eq!(client.tools().await.unwrap()[0]["name"], "fixture");
        client.catalog.as_mut().unwrap().0 -= Duration::from_secs(31);
        assert!(client.tools().await.is_err());
        client.catalog.as_mut().unwrap().0 = std::time::Instant::now();
        let mut slot = Some(client);
        assert!(dispatch(&mut slot, "tools/list", "", &Value::Null).await.is_err());
        assert!(slot.unwrap().catalog.is_none());
    }
}
