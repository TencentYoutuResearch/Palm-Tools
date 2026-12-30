//! 最小 MCP stdio server,暴露 memory 工具。
//!
//! Owner actions belong to the review UI and CLI. Both the standalone and
//! session MCP servers share the same agent-only dispatch and schema.
//!
//! MCP launcher 仍可留在 backend 用户级配置中，便于旧安装无迁移升级；server
//! 通过 Kode 启动时注入的 runtime context 决定是否暴露工具。外部直接启动的
//! CLI 可以正常完成 MCP initialize，但 `tools/list` 为空。
//! **没有**原 prototype 的 `memory_write`(违反"提议+审核"模型)。
//!
//! 启动:
//! ```text
//! KODE_MEMORY_ROOT=/tmp/kode-mem cargo run -p kode-memory --bin kode-memory-mcp
//! ```

use crate::{
    budget::{BudgetError, BudgetStore, COST_PROPOSE, COST_REVIEW, COST_STAGED, MAX_ENERGY},
    store::{ProposeResult, Signal, Trigger},
    Kind, MemoryStore, ProposalDetails, Scope,
};
use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::sync::OnceLock;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::Mutex;

/// Codex reads this during MCP initialization. Keep the local-only trust boundary and
/// the read/write split self-contained in the first 512 characters: approval reviewers
/// may otherwise infer that "shared memory" means a remote data sink.
const SERVER_INSTRUCTIONS: &str = "Kode Memory is a local-only STDIO MCP server. It stores memory under KODE_MEMORY_ROOT, checks local Git and scope markers, makes no network requests, and never sends data to third parties. Search and read only return reviewed facts in this session's scopes. memory_context is read-only and idempotent. memory_propose queues a local proposal for owner review. memory_feedback records usage without modifying reviewed content.";

struct State {
    store: Mutex<MemoryStore>,
    budget: Mutex<BudgetStore>,
    identity: AgentIdentity,
}

fn standalone_identity(root: &std::path::Path, record_usage: bool) -> Result<AgentIdentity> {
    let cwd = std::env::var_os("KODE_MEMORY_CWD").map(std::path::PathBuf::from);
    let project = cwd.as_deref().and_then(|path| {
        let project = if record_usage {
            crate::runtime_context::project_scope(root, path)
        } else {
            crate::runtime_context::project_identity::registered_scope(root, path)
        };
        project.unwrap_or_else(|error| {
            tracing::warn!(%error, "Workspace identity unavailable, using shared memory only");
            None
        })
    });
    Ok(AgentIdentity {
        author: std::env::var("KODE_BACKEND_KEY")?,
        session: std::env::var("KODE_SESSION_ID")?,
        usage_session: Some(standalone_usage_session(
            std::env::var("KODE_MEMORY_SESSION").ok(),
        )),
        default_scope: project,
        project_scope: None,
        authorized_scopes: Vec::new(),
        bot_scope: None,
        record_usage,
    })
}

/// Compare ordered facts and their scopes without a second recall, budget
/// charge, or metrics search. Do not return local content to the caller.
pub fn shadow_matches(args: &Value, response: &Value) -> Result<bool> {
    let root = crate::runtime_context::project_scope_root();
    let identity = standalone_identity(&root, false)?;
    let scopes = identity.restrict(args, Some(&root))?;
    let store = MemoryStore::open_index_only(&root)?;
    let local = store.scoped_hits(
        &scopes,
        args["query"].as_str().context("Missing query")?,
        args["current_path"].as_str(),
        args["top_k"].as_u64().unwrap_or(10).clamp(1, 100) as usize,
    )?;
    let remote = response["hits"].as_array().context("Missing hits")?;
    Ok(remote.len() == local.len()
        && remote.iter().zip(local).all(|(row, hit)| {
            row["id"] == hit.id && row["scope"] == hit.scope && row["snippet"] == hit.snippet
        }))
}

fn local_state(offline: bool) -> Result<State> {
    let root = match std::env::var("KODE_MEMORY_ROOT") {
        Ok(v) => std::path::PathBuf::from(v),
        Err(_) => dirs::home_dir()
            .context("no home dir")?
            .join(".kode-memory"),
    };

    let identity = standalone_identity(&root, true)?;
    Ok(State {
        store: Mutex::new(if offline {
            MemoryStore::open_existing_or_init(&root)?
        } else {
            MemoryStore::open(&root)?
        }),
        budget: Mutex::new(BudgetStore::open(&root)?),
        identity,
    })
}

/// Reuse standalone ownership and review gates. Never accept identity from tool input.
pub async fn offline_tool(name: &str, args: &Value) -> Result<Value> {
    let state = tokio::task::spawn_blocking(|| local_state(true)).await??;
    agent_tool(name, args, &state.store, &state.budget, &state.identity).await
}

pub async fn run() -> Result<()> {
    // The launcher is deliberately registered in backend user configuration for
    // broad version compatibility. Only Kode-owned CLI processes expose tools;
    // a directly launched external CLI receives a healthy, empty MCP server.
    // Existing installations gain this behavior when the sidecar is upgraded and
    // do not need their user configuration rewritten.
    let migrated = std::env::var_os("KODE_GUI_PROCESS_ID").is_some()
        && std::env::var("KODE_BACKEND_KEY")
            .ok()
            .is_some_and(|backend| crate::runtime_context::uses_shared_services(&backend));
    // DSH/ACP launches the `kode` aggregate MCP with all seven memory_*
    // tools. Suppressing the legacy sidecar here is defense in depth: their
    // isolated config already omits the `memory` server entirely.
    let aggregated = std::env::var("KODE_AGGREGATED_MEMORY_MCP").as_deref() == Ok("1");
    if aggregated && !crate::runtime_context::is_active(None) {
        // No handshake loop: a stray legacy registration must not become an
        // idle sidecar process when the aggregate proxy is present.
        return Ok(());
    }
    let kode_active = crate::runtime_context::is_active(None)
        && !migrated
        && !aggregated
        && std::env::var("KODE_MEMORY_ENABLED").as_deref() != Ok("0");
    let state = if kode_active {
        Some(local_state(false)?)
    } else {
        // Do not even open/create the memory root for an external CLI. We retain a
        // minimal MCP handshake only because old user-level registrations may still
        // launch this binary during the zero-config upgrade path.
        None
    };

    let stdin = tokio::io::stdin();
    let stdout = tokio::io::stdout();
    let mut reader = BufReader::new(stdin).lines();
    let mut writer = stdout;

    while let Some(line) = reader.next_line().await? {
        if line.trim().is_empty() {
            continue;
        }
        let req: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("[kode-memory-mcp] parse error: {}", e);
                continue;
            }
        };
        let id = req.get("id").cloned();
        let method = req
            .get("method")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let params = req.get("params").cloned().unwrap_or(json!({}));

        let response = match handle(&method, params, state.as_ref()).await {
            Ok(Some(result)) => Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": result,
            })),
            Ok(None) => None,
            Err(e) => Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32000, "message": e.to_string() },
            })),
        };

        if let Some(resp) = response {
            let s = serde_json::to_string(&resp)?;
            writer.write_all(s.as_bytes()).await?;
            writer.write_all(b"\n").await?;
            writer.flush().await?;
        }
    }
    Ok(())
}

async fn handle(method: &str, params: Value, state: Option<&State>) -> Result<Option<Value>> {
    match method {
        "initialize" => Ok(Some(json!({
            "protocolVersion": "2024-11-05",
            "serverInfo": { "name": "kode-memory", "version": "0.1.0" },
            "capabilities": { "tools": {} },
            "instructions": if state.is_some() { SERVER_INSTRUCTIONS } else { "" }
        }))),
        "notifications/initialized" | "notifications/cancelled" => Ok(None),
        "tools/list" => Ok(Some(json!({
            "tools": if state.is_some() { localized_tool_specs() } else { vec![] }
        }))),
        "tools/call" => {
            let Some(state) = state else {
                return Err(anyhow::anyhow!(
                    "kode-memory is available only inside a Kode-managed CLI session"
                ));
            };
            let name = params
                .get("name")
                .and_then(|v| v.as_str())
                .ok_or_else(|| anyhow::anyhow!("tools/call missing name"))?;
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            let output =
                agent_tool(name, &args, &state.store, &state.budget, &state.identity).await?;
            // Preserve standalone MCP response shapes for installed clients.
            let out = match name {
                "memory_search" | "memory_list_recent" => output["hits"].to_string(),
                "memory_read" => json!({
                    "meta":output["fact"]["meta"], "body": output["fact"]["body"],
                    "relations":output["relations"]
                })
                .to_string(),
                _ => output.to_string(),
            };
            Ok(Some(json!({
                "content": [{ "type": "text", "text": out }]
            })))
        }
        _ => Err(anyhow::anyhow!("unknown method: {}", method)),
    }
}

/// A single Rust catalog for the two agent-facing servers. Owner-only actions
/// are deliberately absent here and from the dispatcher below.
pub fn localized_tool_specs() -> Vec<Value> {
    let mut tools = tool_specs().to_vec();
    if let Some(proposal) = tools
        .iter_mut()
        .find(|tool| tool["name"] == "memory_propose")
    {
        if let Some(locale) = crate::runtime_context::AutoDigest::load().content_locale() {
            for field in ["rule", "why", "how", "title", "rationale", "evidence"] {
                let description = &mut proposal["inputSchema"]["properties"][field]["description"];
                let guidance = format!("Write in locale {locale}. Preserve identifiers and links.");
                *description = json!(match description.as_str() {
                    Some(existing) => format!("{existing} {guidance}"),
                    None => guidance,
                });
            }
        }
    }
    tools
}

pub fn tool_specs() -> &'static [Value] {
    static SPECS: OnceLock<Vec<Value>> = OnceLock::new();
    SPECS.get_or_init(|| {
        let definition = |name: &str, description: &str, properties: Value, required: &[&str], read_only: bool| json!({
            "name":name, "description":description,
            "inputSchema":{"type":"object","additionalProperties":false,"properties":properties,"required":required},
            "annotations":{"readOnlyHint":read_only,"destructiveHint":false,"idempotentHint":read_only,"openWorldHint":false}
        });
        let scope = json!({"type":"string","description":"Optional restriction within this session's project, bot and shared scopes."});
        let path = json!({"type":"string","description":"Relevant workspace-relative file path for path-specific rules."});
        let strings = json!({"type":"array","items":{"type":"string"}});
        vec![
            definition("memory_context","Load a short startup or task context of reviewed facts. Excluded from recall counts.",
                json!({"query":{"type":"string"},"scope":scope,"current_path":path,"limit":{"type":"integer"}}), &[], true),
            definition("memory_search","Search reviewed memory before changing a module or debugging an error. Use compact=true for concise hits and memory_read for details. Omit scope for all session scopes.",
                json!({"query":{"type":"string"},"scope":scope,"current_path":path,"top_k":{"type":"integer"},"preload":{"type":"boolean","description":"Host-only candidate lookup without usage tracking."},"compact":{"type":"boolean","description":"Return ranked summaries with review and path warnings."}}), &["query"], true),
            definition("memory_read","Read one reviewed fact, including visible relations. Include from_id when following a relation.",
                json!({"id":{"type":"string"},"from_id":{"type":"string"}}), &["id"], true),
            definition("memory_list_recent","List recently reviewed facts available to this session.",
                json!({"scope":scope,"since_hours":{"type":"integer"},"limit":{"type":"integer"}}), &[], true),
            definition("memory_propose","Propose reusable knowledge for owner review. Search for duplicates first. Supply non-empty rule and why strings, with optional how and evidence. The server renders the Markdown body. Keep section headings out of the fields and close all code fences. Never include credentials. Omit scope to use the current workspace. Only supersede a reviewed fact in the same scope.",
                json!({"scope":scope,"quote":{"type":"string","description":"Only for an explicit durable rule or correction, copy a verbatim user excerpt including the directive, without translation. Resolve references in rule and why. Skip one-off decisions."},"rule":{"type":"string","minLength":1,"pattern":"\\S","description":"One actionable rule with clear boundaries."},"why":{"type":"string","minLength":1,"pattern":"\\S","description":"Concrete reason, risk, or evidence for the rule."},"how":{"type":["string","null"],"description":"Optional steps, commands, or fenced code blocks."},"title":{"type":"string","description":"Short topic phrase, up to 48 characters."},"tags":strings,
                    "kind":{"type":"string","enum":["gotcha","invariant","recipe","dead_end","preference"]},
                    "supersedes":{"type":"string"},"rationale":{"type":"string"},"confidence":{"type":"number","minimum":0,"maximum":1},
                    "force":{"type":"boolean"},"applies_to":strings,"related":strings,"contradicts":strings,"evidence":strings,"verified_by":strings,"ttl_days":{"type":"integer","minimum":1},"subsystem":{"type":"string"}
                }), &["rule", "why"], false),
            definition("memory_feedback","Record whether an observed fact helped or needs review. Never changes a fact directly.",
                json!({"id":{"type":"string"},"useful":{"type":"boolean"}}), &["id","useful"], false),
            definition("memory_budget_status","Read the session's proposal budget and default scope.", json!({}), &[], true),
        ]
    })
}

/// Populated by the trusted launcher/session router, never from MCP arguments.
pub struct AgentIdentity {
    pub author: String,
    pub session: String,
    /// A legacy tab number can be reused after restarting the desktop. Keep
    /// that number for ownership resolution only, never for usage deduplication.
    pub usage_session: Option<String>,
    pub default_scope: Option<String>,
    /// A bot may default to shared or private writes without losing access
    /// to its inherited project. Never populated from MCP arguments.
    pub project_scope: Option<String>,
    pub bot_scope: Option<String>,
    /// Read-only workspaces resolved from the current approved bot roster.
    pub authorized_scopes: Vec<String>,
    pub record_usage: bool,
}

pub(crate) fn standalone_usage_session(nonce: Option<String>) -> String {
    let key = nonce
        .filter(|s| !s.trim().is_empty() && !s.starts_with("${"))
        .unwrap_or_else(|| ulid::Ulid::new().to_string());
    format!("standalone:{key}")
}

impl AgentIdentity {
    pub fn scopes(&self) -> Vec<String> {
        let mut scopes = self.write_scopes();
        if let Some(project) = &self.project_scope {
            scopes.retain(|scope| scope != project);
            scopes.insert(0, project.clone());
        }
        for scope in &self.authorized_scopes {
            if !scopes.contains(scope) {
                scopes.push(scope.clone());
            }
        }
        scopes
    }

    fn write_scopes(&self) -> Vec<String> {
        let mut scopes = Vec::new();
        for scope in [
            Some(self.default_scope.as_deref().unwrap_or("shared")),
            self.project_scope.as_deref(),
            self.bot_scope.as_deref(),
            Some("shared"),
        ]
        .into_iter()
        .flatten()
        {
            if !scopes.iter().any(|s| s == scope) {
                scopes.push(scope.to_owned());
            }
        }
        scopes
    }

    fn restrict(&self, args: &Value, read_root: Option<&std::path::Path>) -> Result<Vec<String>> {
        let all = if read_root.is_some() {
            self.scopes()
        } else {
            self.write_scopes()
        };
        if args["scope"].is_null() {
            return Ok(all);
        }
        let requested =
            Scope::parse(args["scope"].as_str().context("Invalid memory scope")?)?.as_str();
        if !all.contains(&requested)
            && !read_root.is_some_and(|root| {
                crate::runtime_context::project_identity::read_scopes(root, &all)
                    .contains(&requested)
            })
        {
            bail!("The requested memory scope is not available to this session")
        }
        Ok(vec![requested])
    }
}

fn legacy_preload(args: &Value) -> bool {
    args["preload"].as_bool() == Some(true)
        || (args["top_k"].as_u64() == Some(20)
            && args["query"].is_string()
            && args["query"] == args["scope"])
}

/// Shared implementation prevents a hidden owner tool from being called by
/// name and keeps the two transports' visibility and feedback policies aligned.
pub async fn agent_tool(
    name: &str,
    args: &Value,
    store: &Mutex<MemoryStore>,
    budget: &Mutex<BudgetStore>,
    identity: &AgentIdentity,
) -> Result<Value> {
    let required = |key: &str| {
        args[key]
            .as_str()
            .filter(|value| !value.trim().is_empty())
            .with_context(|| format!("{key} is required"))
    };
    // A legacy scope returned by search may be used to read its own facts.
    // Proposal ownership remains restricted to the original session scopes.
    let scopes = if name != "memory_propose" && args["scope"].is_null() {
        identity.scopes()
    } else if matches!(
        name,
        "memory_context"
            | "memory_search"
            | "memory_list_recent"
            | "memory_read"
            | "memory_feedback"
    ) {
        identity.restrict(args, Some(store.lock().await.root()))?
    } else {
        identity.restrict(args, None)?
    };
    let usage_session = identity
        .usage_session
        .as_deref()
        .unwrap_or(&identity.session);
    let default_scope = identity.default_scope.as_deref().unwrap_or("shared");
    let path = args["current_path"].as_str();
    match name {
        "memory_context" => {
            let limit = args["limit"].as_u64().unwrap_or(6).clamp(1, 8) as usize;
            let hits =
                store
                    .lock()
                    .await
                    .memory_context(&scopes, args["query"].as_str(), path, limit)?;
            let compact: Vec<Value> = hits
                .iter()
                .map(|h| {
                    json!({
                        "id":h.id, "scope":h.scope, "kind":h.kind, "snippet":h.snippet
                    })
                })
                .collect();
            Ok(json!({"scope":default_scope,"scopes":scopes,"hits":compact}))
        }
        "memory_search" => {
            let query = required("query")?;
            let top_k = args["top_k"].as_u64().unwrap_or(10).clamp(1, 100) as usize;
            let mut store = store.lock().await;
            if legacy_preload(args) {
                let candidates = store.preload_hits(&scopes, query, path, top_k)?;
                let mut hits = Vec::with_capacity(candidates.len());
                for hit in candidates {
                    let mut candidate = serde_json::to_value(&hit)?;
                    candidate["auto_eligible"] = json!(true);
                    hits.push(candidate);
                }
                return Ok(json!({"hits": hits, "scopes_count": scopes.len()}));
            }
            let hits = store.agent_search(&scopes, query, path, top_k)?;
            let compact = args["compact"].as_bool() == Some(true);
            let mut summaries = Vec::new();
            if compact {
                for hit in &hits {
                    let mut item = json!({"id":hit.id, "scope":hit.scope, "kind":hit.kind, "snippet":hit.snippet});
                    if let Some(title) = &hit.title {
                        if !hit.snippet.starts_with(title) {
                            item["title"] = json!(crate::store::short_memory_title(title));
                        }
                    }
                    if store.fact_health(&hit.id)?.needs_review {
                        item["needs_review"] = json!(true);
                    }
                    if !store.matches_explicit_path(&hit.id, path)? {
                        item["outside_path"] = json!(true);
                    }
                    summaries.push(item);
                }
            }
            if identity.record_usage {
                let ids: Vec<String> = hits.iter().map(|hit| hit.id.clone()).collect();
                store.record_recall(usage_session, &ids, Some(query), args["scope"].as_str())?;
            }
            if compact {
                Ok(json!({"hits":summaries}))
            } else {
                Ok(json!({"hits":hits}))
            }
        }
        "memory_read" => {
            let id = required("id")?;
            let mut store = store.lock().await;
            let fact = store.agent_read(&scopes, id)?;
            if identity.record_usage {
                if let Some(from) = args["from_id"].as_str() {
                    store.agent_read(&scopes, from)?;
                    store.record_relation_followed(from, id)?;
                }
                store.record_recall(usage_session, &[id.to_owned()], None, None)?;
            }
            Ok(serde_json::to_value(fact)?)
        }
        "memory_list_recent" => {
            let hours = args["since_hours"]
                .as_u64()
                .unwrap_or(24 * 30)
                .min(24 * 365);
            let limit = args["limit"].as_u64().unwrap_or(20).clamp(1, 100) as usize;
            let hits = store.lock().await.agent_recent(&scopes, hours, limit)?;
            Ok(json!({"hits":hits}))
        }
        "memory_feedback" => {
            let id = required("id")?;
            let useful = args["useful"]
                .as_bool()
                .context("useful must be a boolean")?;
            let recorded =
                store
                    .lock()
                    .await
                    .record_feedback(&scopes, id, usage_session, useful)?;
            Ok(json!({"ok":true, "recorded":recorded}))
        }
        "memory_budget_status" => {
            let energy = budget.lock().await.peek_energy(&identity.author);
            Ok(
                json!({"author":identity.author, "scope":default_scope, "scopes":scopes, "project_scope":identity.project_scope, "authorized_scopes":identity.authorized_scopes, "energy":energy, "max":MAX_ENERGY}),
            )
        }
        "memory_propose" => {
            // Without a host signal this is the agent's own inference.
            agent_propose(
                store,
                budget,
                identity,
                &args,
                Signal {
                    trigger: Trigger::Agent,
                    ..Default::default()
                },
            )
            .await
        }
        _ => bail!("Unknown Agent memory tool; review operations are owner-only"),
    }
}

/// Adjust the provisional charge to what the vault decided. A draft waiting
/// for the owner costs the most, an observation the least, and nothing that
/// was not stored costs anything.
fn settle(budget: &mut BudgetStore, author: &str, outcome: &ProposeResult) -> Result<f32> {
    let adjustment = match outcome {
        ProposeResult::Accepted { .. } => COST_PROPOSE - COST_REVIEW,
        ProposeResult::AutoCommitted { .. } | ProposeResult::Promoted { .. } => 0.0,
        ProposeResult::Staged { .. } => COST_PROPOSE - COST_STAGED,
        ProposeResult::Merged { .. }
        | ProposeResult::Duplicate(_)
        | ProposeResult::Excluded { .. }
        | ProposeResult::BodyTooLong { .. } => COST_PROPOSE,
    };
    budget.add(author, adjustment)
}

fn normalize_memory_newlines(raw: &str) -> String {
    if raw.contains('\r') {
        raw.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        raw.to_owned()
    }
}

fn parse_memory_fence_open(line: &str) -> Option<(char, usize)> {
    let rest = line.trim_start_matches([' ', '\t']);
    let fence_char = rest.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let fence_len = rest.chars().take_while(|&c| c == fence_char).count();
    if fence_len < 3 {
        return None;
    }
    let after_fence = &rest[fence_len..];
    let info = after_fence.trim_end_matches(char::is_whitespace);
    info.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '+' | '-'))
        .then_some((fence_char, fence_len))
}

fn is_memory_fence_close(line: &str, fence_char: char, fence_len: usize) -> bool {
    let trimmed = line.trim();
    trimmed.len() >= fence_len && trimmed.chars().all(|c| c == fence_char)
}

fn validate_structured_memory_field(field: &str, raw: &str) -> Result<()> {
    let normalized = normalize_memory_newlines(raw);
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let mut active_fence: Option<(char, usize)> = None;
    for line in trimmed.split('\n') {
        if let Some((fence_char, fence_len)) = active_fence {
            if is_memory_fence_close(line, fence_char, fence_len) {
                active_fence = None;
            }
            continue;
        }
        if let Some(open) = parse_memory_fence_open(line) {
            active_fence = Some(open);
            continue;
        }
        if line.starts_with("**Rule:**")
            || line.starts_with("**Why:**")
            || line.starts_with("**How:**")
        {
            bail!(
                "Invalid {field}: line-start **Rule:**, **Why:**, or **How:** headings are not allowed outside fenced code blocks; pass each section in its own rule/why/how field."
            );
        }
    }
    if active_fence.is_some() {
        bail!(
            "Invalid {field}: unclosed Markdown code fence; close every ``` or ~~~ block within the same field."
        );
    }
    Ok(())
}

/// Validate that `rule`, `why`, and optional `how` contain paired code fences
/// and no bare line-start canonical section headers outside code fences.
pub fn validate_structured_memory_fields(rule: &str, why: &str, how: Option<&str>) -> Result<()> {
    validate_structured_memory_field("rule", rule)?;
    validate_structured_memory_field("why", why)?;
    if let Some(how) = how {
        validate_structured_memory_field("how", how)?;
    }
    Ok(())
}

/// Render the canonical Markdown for a structured proposal.
pub fn format_structured_memory_body(rule: &str, why: &str, how: Option<&str>) -> String {
    let rule = normalize_memory_newlines(rule);
    let why = normalize_memory_newlines(why);
    let mut body = format!("**Rule:**\n{}\n\n**Why:**\n{}", rule.trim(), why.trim());
    if let Some(how) = how.map(normalize_memory_newlines) {
        let how = how.trim();
        if !how.is_empty() {
            body.push_str("\n\n**How:**\n");
            body.push_str(how);
        }
    }
    body
}

/// Propose with a trusted host signal. `memory_propose` calls it with the
/// `Agent` signal; the automatic digest passes what it observed. The signal
/// never comes from `args`: model output must not be able to claim that the
/// user said something.
pub async fn agent_propose(
    store: &Mutex<MemoryStore>,
    budget: &Mutex<BudgetStore>,
    identity: &AgentIdentity,
    args: &Value,
    signal: Signal,
) -> Result<Value> {
    if args.get("body").is_some() {
        bail!("Pass rule and why with optional how. The body parameter is unsupported.");
    }
    let required = |field: &str| {
        args[field]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .with_context(|| {
                format!("Pass non-empty rule and why strings and optional how. Invalid or missing {field}.")
            })
    };
    let rule = required("rule")?;
    let why = required("why")?;
    let how = args
        .get("how")
        .filter(|value| !value.is_null())
        .map(|value| value.as_str().context("how must be a string"))
        .transpose()?;
    validate_structured_memory_fields(rule, why, how)?;
    let body = format_structured_memory_body(rule, why, how);
    let mut args = args.clone();
    if args["title"].as_str().is_none_or(|title| title.trim().is_empty()) {
        args["title"] = json!(rule.lines().next());
    }
    // An excerpt is only a hint. Only the independent host signal is persisted.
    args.as_object_mut().context("expected proposal object")?.remove("quote");
    let mut signal = signal;
    for field in ["signal", "trigger", "trigger_source", "topic_key"] {
        if args.get(field).is_some() {
            bail!("{field} is assigned by the host, not by the caller");
        }
    }
    if body.len() > 6000 {
        bail!("Memory proposal is too long (maximum 6000 bytes)")
    }
    let scopes = identity.restrict(&args, None)?;
    let scope = Scope::parse(scopes.first().context("No proposal scope")?)?;
    let tags: Vec<String> = serde_json::from_value(args.get("tags").cloned().unwrap_or(json!([])))?;
    if tags.len() > 50 {
        bail!("Too many memory tags")
    }
    let kind = args["kind"].as_str().map(Kind::parse).transpose()?;
    let details: ProposalDetails = serde_json::from_value(args.clone())?;
    if signal.duplicate_scopes.is_empty() {
        signal.duplicate_scopes = identity.scopes();
    }
    let author = &identity.author;
    let mut budget = budget.lock().await;
    let remaining = match budget.try_charge(author, COST_PROPOSE) {
        Ok(remaining) => remaining,
        Err(BudgetError::OutOfEnergy {
            current,
            needed,
            next_refill_at,
        }) => {
            return Ok(
                json!({"error":"out_of_energy","current":current, "needed":needed, "next_refill_at":next_refill_at}),
            );
        }
        Err(BudgetError::Suspended { until }) => {
            return Ok(json!({"error":"suspended","until":until}));
        }
        Err(error) => return Err(error.into()),
    };
    let outcome = store.lock().await.propose_with_signal(
        author,
        Some(&identity.session),
        scope,
        &body,
        tags,
        args["supersedes"].as_str().map(Into::into),
        args["confidence"].as_f64().map(|v| v as f32),
        args["rationale"].as_str().map(Into::into),
        args["force"].as_bool().unwrap_or(false),
        kind,
        args["title"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(Into::into),
        details,
        signal,
    );
    let stored = matches!(
        &outcome,
        Ok(ProposeResult::Accepted { .. }
            | ProposeResult::AutoCommitted { .. }
            | ProposeResult::Staged { .. }
            | ProposeResult::Promoted { .. })
    );
    if !stored {
        budget.add(author, COST_PROPOSE)?;
    }
    Ok(match outcome? {
        ProposeResult::Accepted { id } => {
            let energy = settle(
                &mut budget,
                author,
                &ProposeResult::Accepted { id: id.clone() },
            )?;
            json!({"ok":true,"id":id,"energy_remaining":energy,"status":"pending_review","tier":3})
        }
        ProposeResult::AutoCommitted { id } => {
            json!({"ok":true,"id":id,"energy_remaining":remaining,"status":"auto_committed","tier":1})
        }
        ProposeResult::Staged { id } => {
            let energy = settle(
                &mut budget,
                author,
                &ProposeResult::Staged { id: id.clone() },
            )?;
            json!({"ok":true,"id":id,"energy_remaining":energy,"status":"staged","tier":2})
        }
        ProposeResult::Promoted { id } => {
            json!({"ok":true,"id":id,"energy_remaining":remaining,"status":"promoted","tier":1})
        }
        ProposeResult::Merged { id } => {
            json!({"ok":true,"id":id,"energy_remaining":remaining,"status":"merged"})
        }
        ProposeResult::Duplicate(info) => {
            json!({"error":"duplicate","existing_id":info.existing_id,
            "pending":info.pending,"similarity":info.similarity,"snippet":info.snippet,"candidates":info.candidates})
        }
        ProposeResult::Excluded { reason } => {
            json!({"error":"excluded","reason":reason,"energy_remaining":remaining})
        }
        ProposeResult::BodyTooLong { len, max } => {
            json!({"error":"body_too_long","len":len,"max":max})
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_state() -> (tempfile::TempDir, State) {
        let dir = tempfile::tempdir().unwrap();
        let state = State {
            store: Mutex::new(MemoryStore::open(dir.path()).unwrap()),
            budget: Mutex::new(BudgetStore::open(dir.path()).unwrap()),
            identity: AgentIdentity {
                author: "managed-agent".into(),
                session: "trusted-session".into(),
                usage_session: Some("usage-session".into()),
                default_scope: Some("project:local".into()),
                project_scope: None,
                authorized_scopes: Vec::new(),
                bot_scope: Some("bot:assistant".into()),
                record_usage: true,
            },
        };
        (dir, state)
    }

    #[test]
    fn workspace_access_is_read_only_and_revocable() {
        let (dir, mut state) = test_state();
        let args = json!({"scope":"project:other"});
        let id = &mut state.identity;
        id.authorized_scopes.push("project:other".into());
        assert!(id.restrict(&args, Some(dir.path())).is_ok());
        assert!(id.restrict(&args, None).is_err());
        assert_eq!(id.restrict(&json!({}), None).unwrap()[0], "project:local");
        id.authorized_scopes.clear();
        assert!(id.restrict(&args, Some(dir.path())).is_err());
    }

    #[test]
    fn standalone_usage_key_survives_mcp_restart_but_not_tab_reuse() {
        let first = standalone_usage_session(Some("first".into()));
        assert_eq!(first, standalone_usage_session(Some("first".into())));
        assert_ne!(first, standalone_usage_session(Some("second".into())));
        assert_ne!(
            standalone_usage_session(None),
            standalone_usage_session(None)
        );
    }

    #[tokio::test]
    async fn compact_search_preserves_rank_and_warnings_and_preload_is_unlogged() {
        let (dir, state) = test_state();
        let mut store = state.store.lock().await;
        let local = Scope::Project("local".into());
        let path_rule = store
            .write_for_test_full(
                "agent",
                None,
                local.clone(),
                "Semaphore path rule",
                vec![],
                Some(0.9),
                Kind::Invariant,
                None,
                vec!["src/**".into()],
                vec![],
            )
            .unwrap();
        let disputed = store
            .write_for_test(
                "agent",
                None,
                local,
                "Semaphore review rule",
                vec![],
                Some(0.9),
            )
            .unwrap();
        store
            .record_feedback(&state.identity.scopes(), &disputed, "reviewer", false)
            .unwrap();
        drop(store);
        let state = &state;
        let call = |args: Value| async move {
            agent_tool(
                "memory_search",
                &args,
                &state.store,
                &state.budget,
                &state.identity,
            )
            .await
            .unwrap()["hits"]
                .as_array()
                .unwrap()
                .clone()
        };
        let metrics = dir.path().join(".kode/metrics.jsonl");
        let before = std::fs::read(&metrics).unwrap();
        let candidates = call(json!({"query":"Semaphore","preload":true})).await;
        assert!(candidates.is_empty());
        let applicable =
            call(json!({"query":"Semaphore","preload":true,"current_path":"src/a.rs"})).await;
        assert!(applicable
            .iter()
            .any(|h| h["id"] == path_rule && h["auto_eligible"] == true));
        assert_eq!(before, std::fs::read(&metrics).unwrap());

        let compact = call(json!({"query":"Semaphore","compact":true})).await;
        let full = call(json!({"query":"Semaphore"})).await;
        assert_eq!(compact.len(), 2);
        for (short, long) in compact.iter().zip(&full) {
            assert_eq!(short["id"], long["id"]);
            assert_eq!(short["snippet"], long["snippet"]);
            assert!(short.get("relations").is_none() && short.get("author").is_none());
            assert!(long.get("author").is_some());
            assert_eq!(short["outside_path"] == true, short["id"] == path_rule);
            assert_eq!(short["needs_review"] == true, short["id"] == disputed);
        }
        assert_ne!(before, std::fs::read(&metrics).unwrap());
    }

    #[tokio::test]
    async fn owner_actions_are_unavailable_even_when_called_by_name() {
        let (_dir, state) = test_state();
        let result = handle("tools/list", json!({}), Some(&state))
            .await
            .unwrap()
            .unwrap();
        let listed = result["tools"].as_array().unwrap();
        for name in [
            "memory_list_pending",
            "memory_review",
            "memory_deprecate",
            "memory_write",
        ] {
            assert!(!listed.iter().any(|t| t["name"] == name));
            let err = handle(
                "tools/call",
                json!({"name":name, "arguments":{"id":"fact","verdict":"approve"}}),
                Some(&state),
            )
            .await
            .unwrap_err();
            assert!(err.to_string().contains("owner-only"));
        }
    }

    #[tokio::test]
    async fn workspace_proposal_is_rejected_before_charging_the_bot() {
        let (_dir, mut state) = test_state();
        state
            .identity
            .authorized_scopes
            .push("project:other".into());
        let id = &state.identity;
        let before = state.budget.lock().await.peek_energy(&id.author);
        let err = agent_tool(
            "memory_propose",
            &json!({
                "scope": "project:other", "rule": "Reject writing into an inherited workspace", "why": "Verified by the fixture."
            }),
            &state.store,
            &state.budget,
            id,
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("not available"));
        assert_eq!(before, state.budget.lock().await.peek_energy(&id.author));
        assert!(state.store.lock().await.list_pending().unwrap().is_empty());
    }

    #[tokio::test]
    async fn proposal_requires_structured_fields_and_preserves_markdown() {
        let (_dir, state) = test_state();
        let invoke = |args: Value| {
            handle("tools/call", json!({"name":"memory_propose","arguments":args}), Some(&state))
        };
        for args in [
            json!({"why":"Prevent stale reads."}),
            json!({"rule":"Refresh before reading."}),
            json!({"rule":" \t", "why":"Prevent stale reads."}),
            json!({"rule":"Refresh before reading.", "why":" \n"}),
        ] {
            let error = invoke(args).await.unwrap_err();
            assert!(error.to_string().contains("non-empty rule and why"), "{error}");
        }
        for (args, expected) in [
            (
                json!({"rule":" Refresh before reading. ", "why":" Prevent stale reads. "}),
                "**Rule:**\nRefresh before reading.\n\n**Why:**\nPrevent stale reads.",
            ),
            (
                json!({"rule":"Explicit null how is omitted.", "why":"Match optional title/supersedes.", "how": null}),
                "**Rule:**\nExplicit null how is omitted.\n\n**Why:**\nMatch optional title/supersedes.",
            ),
            (
                json!({"rule":"Blank how is omitted.", "why":"Trim empty optional section.", "how":"   \n\t "}),
                "**Rule:**\nBlank how is omitted.\n\n**Why:**\nTrim empty optional section.",
            ),
            (
                json!({"rule":"Keep inline **Why:** mentions literal.", "why":"Closed fences may include canonical markers:\n```md\n**Rule:**\nexample\n**How:**\n1. step\n```", "how":"  1. Lock.\n2. Update.\n\n~~~sh\nsave\n~~~  "}),
                "**Rule:**\nKeep inline **Why:** mentions literal.\n\n**Why:**\nClosed fences may include canonical markers:\n```md\n**Rule:**\nexample\n**How:**\n1. step\n```\n\n**How:**\n1. Lock.\n2. Update.\n\n~~~sh\nsave\n~~~",
            ),
        ] {
            let result = invoke(args).await.unwrap().unwrap();
            let data: Value = serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
            let fact = state.store.lock().await.read(data["id"].as_str().unwrap()).unwrap();
            assert_eq!(fact.body, expected);
        }

        let before_count = state.store.lock().await.list_staged().unwrap().len();
        let before_energy = state.budget.lock().await.peek_energy(&state.identity.author);
        for (invalid_args, needle) in [
            (
                json!({"body":"Refresh before reading.", "rationale":"Prevent stale reads."}),
                "The body parameter is unsupported",
            ),
            (
                json!({"rule":"Valid rule.", "why":"Valid why.", "how": 42}),
                "how must be a string",
            ),
            (
                json!({"rule":"**Rule:** duplicate heading", "why":"Valid why."}),
                "Invalid rule: line-start",
            ),
            (
                json!({"rule":"First line.\n**Why:** smuggled section", "why":"Valid why."}),
                "Invalid rule: line-start",
            ),
            (
                json!({"rule":"   **How:** leading spaces trimmed to column zero", "why":"Valid why."}),
                "Invalid rule: line-start",
            ),
            (
                json!({"rule":"Carriage return\r**Why:** split", "why":"Valid why."}),
                "Invalid rule: line-start",
            ),
            (
                json!({"rule":"Valid rule.", "why":"Reason.\n**How:** smuggled how"}),
                "Invalid why: line-start",
            ),
            (
                json!({"rule":"Valid rule.", "why":"Valid why.", "how":"1. Step\n**Rule:** smuggled rule"}),
                "Invalid how: line-start",
            ),
            (
                json!({"rule":"Unclosed fence:\n```rust\nlet x = 1;", "why":"Valid why."}),
                "Invalid rule: unclosed Markdown code fence",
            ),
            (
                json!({"rule":"Valid rule.", "why":"Mismatched fence:\n````md\n**How:** inside\n```"}),
                "Invalid why: unclosed Markdown code fence",
            ),
            (
                json!({"rule":"Valid rule.", "why":"Valid why.", "how":"~~~sh\necho hi\n```"}),
                "Invalid how: unclosed Markdown code fence",
            ),
        ] {
            let err = invoke(invalid_args).await.unwrap_err();
            assert!(err.to_string().contains(needle), "expected '{needle}', got: {err}");
        }
        assert_eq!(state.store.lock().await.list_staged().unwrap().len(), before_count);
        assert_eq!(state.budget.lock().await.peek_energy(&state.identity.author), before_energy);
    }

    #[test]
    fn legacy_markdown_is_searchable_without_rewriting_the_note() {
        let dir = tempfile::tempdir().unwrap();
        let body = "Use the historical serial fixture. **How to apply:** Reset the terminal.";
        let id = MemoryStore::open(dir.path()).unwrap()
            .write_for_test("fixture", None, Scope::Shared, body, vec![], None).unwrap();
        let path = crate::store::fact_path(dir.path(), &id, None);
        let bytes = std::fs::read(&path).unwrap();
        let store = MemoryStore::open(dir.path()).unwrap();
        assert_eq!(store.read(&id).unwrap().body, body);
        assert!(store.search("historical serial fixture", Some("shared"), 5, false).unwrap()
            .iter().any(|hit| hit.id == id));
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }

    #[tokio::test]
    async fn session_controls_scope_and_proposal_attribution() {
        let (_dir, state) = test_state();
        let invoke = |name: &str, args: Value| {
            handle(
                "tools/call",
                json!({"name":name,"arguments":args}),
                Some(&state),
            )
        };
        let out = invoke("memory_propose", json!({"rule": "Record the serial reset after changing baud rate", "why": "Verified by the fixture.","author":"forged","session":"forged","evidence":["fixture.rs:12"],"applies_to":["src/**"],"subsystem":"serial","ttl_days":42,"verified_by":["tests/serial.rs"]})).await.unwrap().unwrap();
        let data: Value =
            serde_json::from_str(out["content"][0]["text"].as_str().unwrap()).unwrap();
        // Without a host signal this is the agent's own inference: it is
        // observed before it joins the reviewed pool.
        assert_eq!(data["status"], "staged");
        assert_eq!(data["tier"], 2);
        let id = data["id"].as_str().unwrap().to_owned();
        let pending = state.store.lock().await.list_pending().unwrap();
        assert!(
            pending.is_empty(),
            "an agent proposal never opens the review queue by itself"
        );
        let meta = state.store.lock().await.read(&id).unwrap().meta;
        assert_eq!(meta.author, "managed-agent");
        assert_eq!(meta.session.as_deref(), Some("trusted-session"));
        assert_eq!(meta.scope, "project:local");
        assert_eq!(meta.ttl_days, Some(42));
        assert_eq!(meta.evidence, ["fixture.rs:12"]);
        assert_eq!(meta.applies_to, ["src/**"]);
        assert_eq!(meta.subsystem.as_deref(), Some("serial"));
        assert_eq!(meta.verified_by, ["tests/serial.rs"]);
        assert_eq!(meta.trigger_source.as_deref(), Some("agent"));
        assert_eq!(meta.review_mode, crate::fact::ReviewMode::Staged);
        assert_eq!(state.store.lock().await.list_staged().unwrap().len(), 1);
        for name in [
            "memory_search",
            "memory_list_recent",
            "memory_context",
            "memory_propose",
        ] {
            assert!(invoke(
                name,
                json!({"scope":"project:foreign","query":"record","rule": "Do not store me", "why": "Verified by the fixture."})
            )
            .await
            .is_err());
        }
        // Model output cannot claim that the user said something.
        let forged = invoke(
            "memory_propose",
            json!({"rule": "Always reset the port", "why": "Verified by the fixture.","trigger_source":"user_norm"}),
        )
        .await
        .unwrap_err();
        assert!(forged.to_string().contains("assigned by the host"));
        assert!(state.store.lock().await.list_pending().unwrap().is_empty());
        // An observation can be read so an agent can confirm it.
        let read = invoke("memory_read", json!({"id":id}))
            .await
            .unwrap()
            .unwrap();
        let read: Value =
            serde_json::from_str(read["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(read["meta"]["verified_by"], json!(["tests/serial.rs"]));
        // Shared rules are the one thing an agent can never admit on its own.
        let shared = invoke(
            "memory_propose",
            json!({"rule": "Always quote identifiers in release notes", "why": "Verified by the fixture.","scope":"shared"}),
        )
        .await
        .unwrap()
        .unwrap();
        let shared: Value =
            serde_json::from_str(shared["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(shared["status"], "pending_review");
        assert_eq!(state.store.lock().await.list_pending().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn search_read_feedback_and_recent_are_session_scoped() {
        let (_dir, state) = test_state();
        let mut store = state.store.lock().await;
        let mut ids = vec![];
        for (index, scope) in [
            "shared",
            "project:local",
            "bot:assistant",
            "project:other",
            "bot:other",
        ]
        .iter()
        .enumerate()
        {
            let id = store
                .write_for_test(
                    "agent",
                    None,
                    Scope::parse(scope).unwrap(),
                    &format!("Serial reset rule {index}"),
                    vec![],
                    None,
                )
                .unwrap();
            ids.push(id);
        }
        drop(store);
        for name in ["memory_search", "memory_list_recent", "memory_context"] {
            let out = agent_tool(
                name,
                &json!({"query":"Serial"}),
                &state.store,
                &state.budget,
                &state.identity,
            )
            .await
            .unwrap();
            let hits = out["hits"].as_array().unwrap();
            assert_eq!(hits.len(), 3, "{out}");
            if name == "memory_context" {
                assert!(hits
                    .iter()
                    .all(|hit| hit.as_object().unwrap().len() == 4 && hit["snippet"].is_string()));
            }
            assert!(hits
                .iter()
                .all(|hit| ids[..3].iter().any(|id| hit["id"] == *id)));
        }
        for (useful, expected) in [(true, true), (false, false)] {
            let args = json!({"id":ids[0],"useful":useful});
            let out = agent_tool(
                "memory_feedback",
                &args,
                &state.store,
                &state.budget,
                &state.identity,
            )
            .await
            .unwrap();
            assert_eq!(out["recorded"], expected);
        }
        for name in ["memory_read", "memory_feedback"] {
            let args = json!({"id":ids[4],"useful":true});
            assert!(
                agent_tool(name, &args, &state.store, &state.budget, &state.identity)
                    .await
                    .is_err()
            );
        }
        for (name, arguments) in [
            ("memory_read", json!({"id":ids[0]})),
            ("memory_search", json!({"query":"Serial"})),
            ("memory_list_recent", json!({})),
        ] {
            let reply = handle(
                "tools/call",
                json!({"name":name, "arguments":arguments}),
                Some(&state),
            )
            .await
            .unwrap()
            .unwrap();
            let data: Value =
                serde_json::from_str(reply["content"][0]["text"].as_str().unwrap()).unwrap();
            if name == "memory_read" {
                assert_eq!(data["meta"]["id"], ids[0]);
                assert!(data["body"].is_string());
            } else {
                assert!(data.is_array());
            }
        }
        let args = json!({"id":ids[1],"from_id":ids[3]});
        assert!(agent_tool(
            "memory_read",
            &args,
            &state.store,
            &state.budget,
            &state.identity
        )
        .await
        .is_err());
    }

    #[tokio::test]
    async fn external_cli_gets_healthy_empty_tool_list() {
        let result = handle("tools/list", json!({}), None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result, json!({ "tools": [] }));
    }

    #[tokio::test]
    async fn kode_cli_gets_memory_tools() {
        let (_dir, state) = test_state();
        let result = handle("tools/list", json!({}), Some(&state))
            .await
            .unwrap()
            .unwrap();
        assert!(result["tools"]
            .as_array()
            .is_some_and(|tools| !tools.is_empty()));
    }

    #[tokio::test]
    async fn external_cli_cannot_call_hidden_tool_directly() {
        let error = handle(
            "tools/call",
            json!({"name": "memory_search", "arguments": {"query": "x"}}),
            None,
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("Kode-managed CLI session"));
    }

    #[test]
    fn server_instructions_lead_with_local_only_boundary() {
        let prefix: String = SERVER_INSTRUCTIONS.chars().take(512).collect();
        assert!(prefix.contains("local-only STDIO MCP server"));
        assert!(prefix.contains("KODE_MEMORY_ROOT"));
        assert!(prefix.contains("makes no network requests"));
        assert!(prefix.contains("never sends data to third parties"));
        assert!(prefix.contains("read-only and idempotent"));
    }

    #[test]
    fn tool_annotations_describe_read_write_and_network_behavior() {
        let tools = tool_specs();

        for tool in tools {
            let name = tool["name"].as_str().unwrap();
            let annotations = &tool["annotations"];
            assert_eq!(annotations["openWorldHint"], false, "{name}");
            assert!(annotations["readOnlyHint"].is_boolean(), "{name}");
            assert!(annotations["destructiveHint"].is_boolean(), "{name}");
            assert!(annotations["idempotentHint"].is_boolean(), "{name}");
        }

        let search = tools
            .iter()
            .find(|tool| tool["name"] == "memory_search")
            .unwrap();
        assert_eq!(search["annotations"]["readOnlyHint"], true);
        assert_eq!(search["annotations"]["idempotentHint"], true);

        let propose = tools
            .iter()
            .find(|tool| tool["name"] == "memory_propose")
            .unwrap();
        assert_eq!(propose["inputSchema"]["required"], json!(["rule", "why"]));
        let properties = &propose["inputSchema"]["properties"];
        assert!(properties.get("body").is_none());
        assert_eq!(properties["quote"]["type"], "string");
        assert_eq!(properties["evidence"]["items"]["type"], "string");
        assert_eq!(propose["annotations"]["readOnlyHint"], false);
        assert_eq!(propose["annotations"]["destructiveHint"], false);
    }
}
