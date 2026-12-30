//! Codex command hook entrypoint.
//!
//! Codex hooks currently execute command handlers only. This module adapts the
//! existing kode-memory prompt-only workflow to Codex by:
//! - returning memory guidance as `SessionStart` additional developer context;
//! - relaying session/prompt/tool lifecycle events to kode GUI through `KODE_HOOK_SOCK`;
//! - conservatively continuing `Stop` when an explicit memory trigger appears
//!   but no memory proposal was made.

use std::collections::HashSet;
#[cfg(all(any(unix, windows), not(test)))]
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};

const CODEX_BACKENDS: &[&str] = &["codex"];

const MEMORY_TRIGGER_MARKERS: &[&str] = &[
    "记住",
    "以后都",
    "以后用",
    "以后不要",
    "别再",
    "不要再",
    "这是规范",
    "这个规范",
    "就这么定",
    "用户拍板",
    "remember",
    "always use",
    "never again",
];

#[derive(Debug, Deserialize)]
struct HookInput {
    #[serde(default)]
    hook_event_name: String,
    #[serde(default)]
    cwd: Option<PathBuf>,
    #[serde(default)]
    transcript_path: Option<PathBuf>,
    #[serde(default)]
    stop_hook_active: bool,
    #[serde(default)]
    last_assistant_message: Option<String>,
    #[serde(default)]
    prompt: Option<String>,
    #[serde(default)]
    user_message: Option<String>,
    #[serde(default)]
    session_id: Value,
}

/// Run from the `kode-memory codex-hook` CLI subcommand.
pub fn run() -> Result<()> {
    // Hooks are installed in Codex's user configuration so upgrades remain
    // automatic. Outside a Kode-owned Codex process they must be invisible:
    // no prompt injection, no Stop blocking, and no relay side effects.
    let Some(backend) = crate::runtime_context::active_backend_for(CODEX_BACKENDS) else {
        return Ok(());
    };
    let mut input = String::new();
    std::io::Read::read_to_string(&mut std::io::stdin(), &mut input)?;
    let enabled = std::env::var("KODE_MEMORY_PROMPT_ENABLED").as_deref() != Ok("0")
        && std::env::var("KODE_MEMORY_ENABLED").as_deref() != Ok("0");
    if let Some(output) = handle_json_with_policy(&input, &backend, enabled)? {
        println!("{output}");
    }
    Ok(())
}

#[cfg(test)]
fn handle_json(input: &str, backend: &str) -> Result<Option<String>> {
    handle_json_with_policy(input, backend, true)
}

fn handle_json_with_policy(input: &str, backend: &str, enabled: bool) -> Result<Option<String>> {
    if input.trim().is_empty() {
        return Ok(None);
    }
    let hook: HookInput = serde_json::from_str(input).context("parse Codex hook stdin JSON")?;

    match hook.hook_event_name.as_str() {
        "SessionStart" => {
            relay_to_kode(input)?;
            if enabled { session_start_output(&hook, backend) } else { Ok(None) }
        }
        "Stop" => {
            relay_to_kode(input)?;
            if enabled { stop_output(&hook, backend) } else {
                crate::runtime_context::event("guard_eval", json!({"backend":backend,"trigger":false,"decision":"disabled","missed":false}));
                Ok(None)
            }
        },
        "UserPromptSubmit" => {
            relay_to_kode(input)?;
            if enabled { auto_recall_output(&hook) } else { Ok(None) }
        }
        "PermissionRequest" | "PreToolUse" => {
            relay_to_kode(input)?;
            Ok(None)
        }
        _ => Ok(None),
    }
}

fn session_start_output(hook: &HookInput, backend: &str) -> Result<Option<String>> {
    let cwd = hook.cwd.as_deref().unwrap_or_else(|| Path::new(""));
    let prompt = crate::prompt::build(cwd, backend);
    if prompt.trim().is_empty() {
        return Ok(None);
    }
    Ok(Some(
        json!({
            "hookSpecificOutput": {
                "hookEventName": "SessionStart",
                "additionalContext": prompt
            }
        })
        .to_string(),
    ))
}

/// Silent, deduplicated prompt-time recall for the TUI/PTY Codex family.
/// Any failure stays invisible: hooks must never slow down or block a prompt.
fn auto_recall_output(hook: &HookInput) -> Result<Option<String>> {
    if std::env::var("KODE_MEMORY_AUTO_RECALL").as_deref() == Ok("0") {
        return Ok(None);
    }
    let query = hook
        .prompt
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or(hook.user_message.as_deref())
        .unwrap_or_default();
    let session = crate::mcp_server::standalone_usage_session(
        std::env::var("KODE_MEMORY_SESSION")
            .ok()
            .filter(|s| !s.trim().is_empty() && !s.starts_with("${"))
            .or_else(|| hook.session_id.as_str().map(str::to_owned)),
    );
    let root = crate::runtime_context::project_scope_root();
    let cwd = hook.cwd.clone()
        .filter(|cwd| !cwd.as_os_str().is_empty())
        .or_else(|| std::env::var_os("KODE_MEMORY_CWD").map(PathBuf::from))
        .unwrap_or_default();
    let text = crate::store::auto_recall_for_prompt(&root, &cwd, query, &session)
        .unwrap_or(None);
    Ok(text.map(|text| {
        json!({
            "hookSpecificOutput": {
                "hookEventName": "UserPromptSubmit",
                "additionalContext": text
            }
        })
        .to_string()
    }))
}

fn stop_output(hook: &HookInput, backend: &str) -> Result<Option<String>> {
    if hook.stop_hook_active {
        crate::runtime_context::event("guard_eval", json!({"backend":backend,"trigger":false,"decision":"recursive","missed":false}));
        return Ok(None);
    }

    let transcript = read_transcript_excerpt(hook.transcript_path.as_deref())?;
    let mut searchable = String::new();
    searchable.push_str(&transcript);
    if let Some(last) = &hook.last_assistant_message {
        searchable.push('\n');
        searchable.push_str(last);
    }

    let (search_available, proposal_seen) = memory_tool_evidence(&transcript);
    let trigger = contains_any(&searchable, MEMORY_TRIGGER_MARKERS);
    let missed = trigger && !proposal_seen;
    let block = missed && search_available;
    crate::runtime_context::event("guard_eval", json!({"backend":backend,"trigger":trigger,
        "decision":if block {"block"} else {"allow"},"missed":missed}));
    if !block {
        if trigger { crate::runtime_context::event("propose_skip", json!({"backend":backend,"proposal_seen":proposal_seen})); }
        return Ok(None);
    }

    let cwd = hook.cwd.as_deref().unwrap_or_else(|| Path::new(""));
    let scope = project_scope(cwd);
    let reason = format!(
        "当前 {backend} 会话（目录提示 {scope}）出现长期规范或显式记忆请求。先用 memory_search 查重，确有长期价值时调用 memory_propose(rule=结论, why=原因, how=可选步骤, evidence=[依据], quote=明确长期规范的未翻译原话)。由服务端绑定作者和范围。工具不可用、已有等价事实、out_of_energy 或无需沉淀时直接结束。"
    );

    Ok(Some(
        json!({
            "decision": "block",
            "reason": reason
        })
        .to_string(),
    ))
}

/// Tool names in messages are not evidence that a session has working MCP tools.
/// Normalize every `mcp__<server>__memory_*` aggregate tool name (legacy
/// `memory` sidecar, `kode-shared-services` and the `kode` aggregate proxy)
/// to the bare memory tool name. Names in prose are never evidence.
fn memory_tool_name(name: &str) -> &str {
    if name.starts_with("memory_") {
        return name;
    }
    name.rsplit_once("__")
        .map(|(_, tail)| tail)
        .filter(|tail| tail.starts_with("memory_"))
        .unwrap_or(name)
}

fn memory_tool_evidence(transcript: &str) -> (bool, bool) {
    let mut search_calls = HashSet::new();
    let mut search_available = false;
    let mut proposal_seen = false;
    for line in transcript.lines() {
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if entry["type"] != "response_item" {
            continue;
        }
        let payload = &entry["payload"];
        match payload["type"].as_str() {
            Some("function_call") => {
                let name = memory_tool_name(payload["name"].as_str().unwrap_or(""));
                if name == "memory_propose" {
                    proposal_seen = true;
                }
                if name == "memory_search" {
                    if let Some(id) = payload["call_id"].as_str() {
                        search_calls.insert(id.to_string());
                    }
                }
            }
            Some("function_call_output") => {
                if !payload["call_id"]
                    .as_str()
                    .is_some_and(|id| search_calls.contains(id))
                {
                    continue;
                }
                // The memory MCP returns a JSON search-hit array (including []).
                // Error strings, discovery results, and unmatched calls fail open.
                search_available = memory_search_result_succeeded(&payload["output"]);
            }
            _ => {}
        }
    }
    (search_available, proposal_seen)
}

fn memory_search_result_succeeded(output: &Value) -> bool {
    let parsed = output
        .as_str()
        .and_then(|text| serde_json::from_str::<Value>(text).ok());
    let output = parsed.as_ref().unwrap_or(output);
    if output.get("isError").and_then(Value::as_bool) == Some(true) {
        return false;
    }
    if output.is_array() || output["hits"].is_array() {
        return true;
    }
    output
        .get("content")
        .and_then(Value::as_array)
        .is_some_and(|content| {
            content.iter().any(|block| {
                block["text"]
                    .as_str()
                    .and_then(|text| serde_json::from_str::<Value>(text).ok())
                    .is_some_and(|value| value.is_array() || value["hits"].is_array())
            })
        })
}

fn contains_any(haystack: &str, needles: &[&str]) -> bool {
    let lower = haystack.to_lowercase();
    needles
        .iter()
        .any(|needle| lower.contains(&needle.to_lowercase()))
}

fn read_transcript_excerpt(path: Option<&Path>) -> Result<String> {
    let Some(path) = path else {
        return Ok(String::new());
    };
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(_) => return Ok(String::new()),
    };
    const MAX_BYTES: usize = 1024 * 1024;
    let start = bytes.len().saturating_sub(MAX_BYTES);
    Ok(String::from_utf8_lossy(&bytes[start..]).to_string())
}

fn project_scope(cwd: &Path) -> String {
    cwd.file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .map(|s| format!("project:{s}"))
        .unwrap_or_else(|| "shared".to_string())
}

#[cfg(test)]
fn relay_to_kode(_input: &str) -> Result<()> {
    // Unit tests exercise parsing/output, never a developer's live host socket.
    Ok(())
}

#[cfg(not(test))]
fn relay_to_kode(input: &str) -> Result<()> {
    let Ok(sock) = std::env::var("KODE_HOOK_SOCK") else {
        return Ok(());
    };
    if sock.is_empty() {
        return Ok(());
    }
    if crate::runtime_context::active_backend_for(CODEX_BACKENDS).is_none() {
        return Ok(());
    }

    let tab_id = std::env::var("KODE_SESSION_ID").ok();
    let rewritten = rewrite_payload(input, tab_id.as_deref());
    write_unix_line(Path::new(&sock), &rewritten)
}

#[cfg(test)]
fn supports_backend_key(backend: &str) -> bool {
    crate::runtime_context::backend_matches("codex", backend)
}

/// 把 Codex hook payload 改写成 GUI relay 可路由的形式。
///
/// Codex 原始 `session_id` 是 rollout/session uuid；GUI HookRelay 的 `session_id`
/// 是 kode tab id(u64)。这里保留原 uuid 到 `codex_session_uuid`，再把 `session_id`
/// 改成 `$KODE_SESSION_ID`，使 `SessionStart.transcript_path` 能精确 retarget 对应 tab。
fn rewrite_payload(input: &str, tab_id: Option<&str>) -> String {
    let mut payload: Value = serde_json::from_str(input).unwrap_or_else(|_| json!({}));

    if let Some(orig) = payload.get("session_id").cloned() {
        if orig.is_string() {
            payload["codex_session_uuid"] = orig;
        }
    }

    if let Some(tab_id) = tab_id {
        if !tab_id.is_empty() {
            payload["session_id"] = Value::String(tab_id.to_string());
        }
    }

    payload.to_string()
}

#[cfg(all(unix, not(test)))]
fn write_unix_line(path: &Path, line: &str) -> Result<()> {
    let mut stream = match std::os::unix::net::UnixStream::connect(path) {
        Ok(s) => s,
        Err(_) => return Ok(()),
    };
    stream.write_all(line.as_bytes())?;
    stream.write_all(b"\n")?;
    Ok(())
}

#[cfg(all(not(unix), not(test)))]
fn write_unix_line(path: &Path, line: &str) -> Result<()> {
    let mut stream = match std::fs::OpenOptions::new().write(true).open(path) {
        Ok(stream) => stream,
        Err(_) => return Ok(()),
    };
    stream.write_all(line.as_bytes())?;
    stream.write_all(b"\n")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn search_transcript() -> tempfile::NamedTempFile {
        use std::io::Write;
        let mut transcript = tempfile::NamedTempFile::new().unwrap();
        writeln!(transcript, "{}", json!({
            "type": "response_item",
            "payload": {"type":"function_call","name":"mcp__memory__memory_search","call_id":"search"}
        })).unwrap();
        writeln!(
            transcript,
            "{}",
            json!({
                "type": "response_item",
                "payload": {"type":"function_call_output","call_id":"search","output":"[]"}
            })
        )
        .unwrap();
        transcript
    }

    #[test]
    fn codex_family_requires_bound_kode_backend() {
        for backend in ["codex", "tcodex"] {
            assert_eq!(
                crate::runtime_context::active_backend_for_values(
                    Some("1"),
                    Some("42"),
                    Some(backend),
                    CODEX_BACKENDS
                ),
                Some(backend)
            );
            for (host, session_id) in [
                (None, Some("42")),
                (Some("1"), None),
                (Some("0"), Some("42")),
            ] {
                assert!(crate::runtime_context::active_backend_for_values(
                    host,
                    session_id,
                    Some(backend),
                    CODEX_BACKENDS
                )
                .is_none());
            }
        }
        for backend in ["builtin-codex", "custom-codex"] {
            assert_eq!(
                crate::runtime_context::active_backend_for_values(
                    Some("1"),
                    Some("42"),
                    Some(backend),
                    CODEX_BACKENDS
                ),
                Some(backend)
            );
        }
        for backend in ["tclaude", "claude", "codex-wrapper"] {
            assert!(crate::runtime_context::active_backend_for_values(
                Some("1"),
                Some("42"),
                Some(backend),
                CODEX_BACKENDS
            )
            .is_none());
        }
    }

    #[test]
    fn tcodex_session_start_and_stop_use_actual_backend_author() {
        let start = handle_json(
            r#"{"hook_event_name":"SessionStart","cwd":"/tmp/kode"}"#,
            "tcodex",
        )
        .unwrap()
        .unwrap();
        let start: Value = serde_json::from_str(&start).unwrap();
        let context = start["hookSpecificOutput"]["additionalContext"]
            .as_str()
            .unwrap();
        assert!(context.contains("backend=`tcodex`"));
        assert!(!context.contains("author="));
        assert!(!context.contains("author=\"codex\""));

        let transcript = search_transcript();
        let stop = handle_json(
            &json!({"hook_event_name":"Stop","cwd":"/tmp/kode","last_assistant_message":"记住这条规范","transcript_path":transcript.path()}).to_string(),
            "tcodex",
        ).unwrap().unwrap();
        let stop: Value = serde_json::from_str(&stop).unwrap();
        let reason = stop["reason"].as_str().unwrap();
        assert_eq!(stop["decision"], "block");
        assert!(reason.contains("tcodex"));
        assert!(!reason.contains("author=\"codex\""));
        assert!(reason.contains("project:kode"));
        assert!(handle_json(
            r#"{"hook_event_name":"Stop","stop_hook_active":true}"#,
            "tcodex"
        )
        .unwrap()
        .is_none());
    }

    #[test]
    fn rewrites_tcodex_session_id_without_changing_rollout_path() {
        let input = r#"{"session_id":"tcodex-uuid","transcript_path":"/home/test/.tcodex/sessions/rollout.jsonl","hook_event_name":"SessionStart"}"#;
        let payload: Value = serde_json::from_str(&rewrite_payload(input, Some("44"))).unwrap();
        assert_eq!(payload["session_id"], "44");
        assert_eq!(payload["codex_session_uuid"], "tcodex-uuid");
        assert_eq!(
            payload["transcript_path"],
            "/home/test/.tcodex/sessions/rollout.jsonl"
        );
    }

    #[test]
    fn tcodex_lifecycle_events_relay_without_prompt_output() {
        for event in ["PermissionRequest", "UserPromptSubmit", "PreToolUse"] {
            let input = json!({"hook_event_name": event, "session_id": "tcodex-uuid"}).to_string();
            assert!(handle_json(&input, "tcodex").unwrap().is_none());
        }
    }

    #[test]
    fn accepts_codex_family_backend_keys() {
        assert!(supports_backend_key("codex"));
        assert!(supports_backend_key("tcodex"));
        assert!(!supports_backend_key("tclaude"));
    }

    #[test]
    fn disabled_prompt_does_not_inject_or_block() {
        let transcript = search_transcript();
        for event in ["SessionStart", "Stop"] {
            let input = json!({"hook_event_name":event, "last_assistant_message":"记住这条规范","transcript_path":transcript.path()});
            assert!(handle_json_with_policy(&input.to_string(), "codex", false).unwrap().is_none());
        }
    }

    #[test]
    fn shared_services_tool_evidence_supports_wrapped_hits_and_proposals() {
        let search = json!({"type":"response_item","payload":{"type":"function_call","name":"mcp__kode-shared-services__memory_search","call_id":"s"}});
        let result = json!({"type":"response_item","payload":{"type":"function_call_output","call_id":"s","output":{"content":[{"type":"text","text":"{\"hits\":[]}" }]}}});
        let proposal = json!({"type":"response_item","payload":{"type":"function_call","name":"mcp__kode-shared-services__memory_propose","call_id":"p"}});
        assert_eq!(memory_tool_evidence(&format!("{search}\n{result}\n{proposal}")), (true,true));
    }

    #[test]
    fn aggregate_kode_mcp_tool_names_are_recognized() {
        let search = json!({"type":"response_item","payload":{"type":"function_call","name":"mcp__kode__memory_search","call_id":"s"}});
        let result = json!({"type":"response_item","payload":{"type":"function_call_output","call_id":"s","output":{"content":[{"type":"text","text":"{\"hits\":[]}" }]}}});
        let proposal = json!({"type":"response_item","payload":{"type":"function_call","name":"mcp__kode__memory_propose","call_id":"p"}});
        assert_eq!(memory_tool_evidence(&format!("{search}\n{result}\n{proposal}")), (true, true));
        assert_eq!(memory_tool_name("mcp__kode__memory_read"), "memory_read");
        assert_eq!(memory_tool_name("mcp__memory__memory_feedback"), "memory_feedback");
        assert_eq!(memory_tool_name("some_other_tool"), "some_other_tool");
    }

    #[test]
    fn stop_relays_the_lifecycle_event_like_other_hooks() {
        // cfg(test) relay_to_kode is a no-op; this guards that a Stop event
        // still goes through the relay branch without breaking the gatekeeper.
        let transcript = search_transcript();
        let out = handle_json(
            &json!({"hook_event_name":"Stop","cwd":"/tmp/kode","last_assistant_message":"记住这条规范","transcript_path":transcript.path()}).to_string(),
            "codex",
        ).unwrap().unwrap();
        assert!(out.contains(r#""decision":"block""#));
    }

    #[test]
    fn session_start_returns_additional_context() {
        let out = handle_json(
            r#"{"hook_event_name":"SessionStart","cwd":"/tmp/kode","session_id":"abc"}"#,
            "codex",
        )
        .unwrap()
        .unwrap();
        assert!(out.contains("hookSpecificOutput"));
        assert!(out.contains("SessionStart"));
        assert!(out.contains("project:kode"));
        assert!(out.contains("<kode-memory>"));
    }

    #[test]
    fn stop_noops_when_already_active() {
        let out = handle_json(
            r#"{"hook_event_name":"Stop","stop_hook_active":true}"#,
            "codex",
        )
        .unwrap();
        assert!(out.is_none());
    }

    #[test]
    fn stop_blocks_on_explicit_memory_trigger_without_propose() {
        let transcript = search_transcript();
        let out = handle_json(
            &json!({"hook_event_name":"Stop","cwd":"/tmp/kode","last_assistant_message":"用户说：记住，以后都用 X。","transcript_path":transcript.path()}).to_string(),
            "codex",
        )
        .unwrap()
        .unwrap();
        assert!(out.contains(r#""decision":"block""#));
        assert!(out.contains("memory_search"));
        assert!(out.contains("project:kode"));
    }

    #[test]
    fn stop_noops_when_memory_propose_already_seen() {
        use std::io::Write;
        let mut transcript = search_transcript();
        writeln!(transcript, "{}", json!({
            "type": "response_item",
            "payload": {"type":"function_call","name":"mcp__memory__memory_propose","call_id":"propose"}
        })).unwrap();
        let out = handle_json(
            &json!({"hook_event_name":"Stop","last_assistant_message":"记住这条。","transcript_path":transcript.path()}).to_string(),
            "codex",
        )
        .unwrap();
        assert!(out.is_none());
    }

    #[test]
    fn stop_noops_without_working_memory_tools() {
        for path in [None, Some("/missing/transcript.jsonl")] {
            let input = json!({
                "hook_event_name":"Stop", "last_assistant_message":"记住这条规范",
                "transcript_path":path
            });
            assert!(handle_json(&input.to_string(), "codex").unwrap().is_none());
        }
    }

    #[test]
    fn memory_evidence_ignores_mentions_discovery_and_failed_searches() {
        assert_eq!(
            memory_tool_evidence(
                r#"{"type":"response_item","payload":{"type":"message","role":"developer","content":[{"text":"记住，memory_search / memory_propose"}]}}"#
            ),
            (false, false)
        );
        let call = json!({"type":"response_item","payload":{"type":"function_call","name":"mcp__memory__memory_search","call_id":"search"}});
        for output in [
            json!("tool not found"),
            json!({"isError":true,"content":[{"text":"[]"}]}),
            json!({"error":"connection failed"}),
        ] {
            let result = json!({"type":"response_item","payload":{"type":"function_call_output","call_id":"search","output":output}});
            assert_eq!(
                memory_tool_evidence(&format!("{call}\n{result}")),
                (false, false)
            );
        }
        let discovery = json!({"type":"response_item","payload":{"type":"function_call","name":"tool_search","call_id":"search","arguments":"memory_search"}});
        let result = json!({"type":"response_item","payload":{"type":"function_call_output","call_id":"search","output":"[]"}});
        assert_eq!(
            memory_tool_evidence(&format!("{discovery}\n{result}")),
            (false, false)
        );
        assert!(memory_search_result_succeeded(&json!({
            "content":[{"type":"text","text":"[]"}]
        })));
    }

    #[test]
    fn stop_does_not_treat_proposal_mentions_as_real_calls() {
        let transcript = search_transcript();
        let input = json!({
            "hook_event_name":"Stop","last_assistant_message":"记住这条。已调用 memory_propose。",
            "transcript_path":transcript.path()
        });
        assert!(handle_json(&input.to_string(), "codex").unwrap().is_some());
    }

    #[test]
    fn rewrites_session_id_to_tab_id_and_preserves_codex_uuid() {
        let input = r#"{"session_id":"codex-uuid","transcript_path":"/p/rollout.jsonl","hook_event_name":"SessionStart","source":"startup","model":"gpt-5"}"#;
        let out = rewrite_payload(input, Some("42"));
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["session_id"], "42");
        assert_eq!(v["codex_session_uuid"], "codex-uuid");
        assert_eq!(v["transcript_path"], "/p/rollout.jsonl");
        assert_eq!(v["hook_event_name"], "SessionStart");
    }

    #[test]
    fn missing_tab_id_keeps_original_codex_session_id() {
        let input = r#"{"session_id":"codex-uuid","hook_event_name":"UserPromptSubmit"}"#;
        let out = rewrite_payload(input, None);
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["session_id"], "codex-uuid");
        assert_eq!(v["codex_session_uuid"], "codex-uuid");
    }
}
