//! Precise `BackendCapabilities` matrix for the built-in CLI backends and
//! ACP-configured backends.
//!
//! The values are derived from the code that actually implements each feature,
//! not from guessed CLI behaviour:
//!
//! - `kode-core/src/config.rs::Config::default()`: `acp` specs (codebuddy /
//!   opencode / antigravity), `model_flag` (all built-ins), `permission_mode_flag`
//!   (codebuddy, claude family, codex family), `mcp_setup` and enabled presets.
//! - `crates/kode-bridge/src/semantic.rs`: jsonl semantic parsing covers
//!   codebuddy / claude family / codex family / cursor / kimi; opencode has no
//!   transcript lines and gets its semantic events from ACP instead.
//!   `ask_user_question` / `plan_proposed` are emitted only for codebuddy and
//!   the claude family (and by `acp.rs` for structured sessions).
//! - `crates/kode-bridge/src/acp.rs`: `session/new` / `session/load`,
//!   `session/set_mode`, `session/set_model`, `session/request_permission`
//!   (ask/plan/respond) and structured `message` events. This is the only
//!   control plane that does not depend on PTY keystroke automation, hence
//!   `control_mode` is reserved for structured ACP backends.
//! - `model_switch.rs` / `permission_switch.rs`: native PTY menu automation
//!   for model changes (generic menu, plus codex/cursor special cases) and
//!   permission changes (codex `/permissions` preset, generic mode cycling
//!   gated on `permission_mode_flag` in `lib.rs::permission_snapshot`).
//! - `hosted_sessions.rs` (`create_session_route`, `select_target_runtime`) and
//!   `lib.rs::create_session`: headless placement spawns an in-process PTY (or
//!   an ACP child) with an absolute `cwd`, so Kode-managed worktrees are
//!   available to every built-in; ACP `session/new` also carries `cwd`.
//! - `kode-core/src/session/backend.rs::all_profiles` /
//!   `session/mod.rs::inject_resume_flag`: resume flags/subcommands exist for
//!   all built-in profiles (including `--session` for opencode/kimi); ACP
//!   `session/load` is agent-advertised, so a generic ACP key stays conservative.
//!
//! Unknown keys return `BackendCapabilities::default()` (all false): the
//! scheduler must never assume a capability for an unconfigured backend. Keys
//! whose name contains `acp` (or starts with `acp_`) are ACP-configured
//! backends and get the structured ACP baseline.

use kode_protocol::BackendCapabilities;
use serde_json::{json, Map, Value};

/// An ACP-configured backend key: `acp_*`, `*-acp`, or any key containing `acp`.
pub fn is_acp_key(key: &str) -> bool {
    key.to_ascii_lowercase().contains("acp")
}

fn caps(
    structured_acp: bool,
    ask_user_question: bool,
    plan_approval: bool,
    permission_switch: bool,
    semantic_stream: bool,
    control_mode: bool,
) -> BackendCapabilities {
    BackendCapabilities {
        structured_acp,
        headless: true,
        ask_user_question,
        plan_approval,
        model_switch: true,
        permission_switch,
        resume: true,
        worktree: true,
        semantic_stream,
        control_mode,
    }
}

fn acp_caps() -> BackendCapabilities {
    BackendCapabilities {
        structured_acp: true,
        headless: true,
        ask_user_question: true,
        plan_approval: true,
        model_switch: true,
        permission_switch: true,
        // session/load is advertised by the agent; do not assume it.
        resume: false,
        worktree: true,
        semantic_stream: true,
        control_mode: true,
    }
}

/// Capability matrix of one backend key. Unknown keys are conservative.
pub fn capabilities_for(key: &str) -> BackendCapabilities {
    let key = key.trim().to_ascii_lowercase();
    match key.as_str() {
        // config.rs: acp = Some(AcpSpec::flag()); semantic.rs parses its jsonl;
        // permission_mode_flag / model_flag are set; resume = --resume.
        "codebuddy" => caps(true, true, true, true, true, true),
        // claude family: parse_claude emits ask_user_question / plan_proposed,
        // permission_mode_flag = --permission-mode, model_flag = --model.
        "claude" | "claude-internal" | "tclaude" => caps(false, true, true, true, true, false),
        // codex family: --ask-for-approval + codex /permissions preset; semantic
        // parse_codex emits message/turn events but no structured ask/plan.
        "codex" | "tcodex" => caps(false, false, false, true, true, false),
        // cursor: model menu automation + cursor transcript tail; no
        // permission_mode_flag in config.rs.
        "cursor" => caps(false, false, false, false, true, false),
        // kimi: wire.jsonl semantic tail, --model, --session resume; no
        // permission_mode_flag.
        "kimi" => caps(false, false, false, false, true, false),
        // opencode: ACP (`opencode acp`) is the default transport; structured
        // control plane, `--session <id>` resume profile, no jsonl semantic
        // parser (events come from the ACP client).
        "opencode" => caps(true, true, true, true, true, true),
        // Another built-in ACP preset (config.rs `antigravity`).
        "antigravity" => acp_caps(),
        _ if is_acp_key(&key) => acp_caps(),
        _ => BackendCapabilities::default(),
    }
}

/// `key -> BackendCapabilities` object for `/api/v1/worker/inventory`.
pub fn capabilities_map(keys: &[String]) -> Value {
    let mut out = Map::new();
    for key in keys {
        if out.contains_key(key) {
            continue;
        }
        out.insert(
            key.clone(),
            serde_json::to_value(capabilities_for(key)).unwrap_or_else(|_| json!({})),
        );
    }
    Value::Object(out)
}

/// Additively write `capabilities` into every backend row that has a `key`.
///
/// Handles both the bare array and `{"backends":[...]}` shapes returned by
/// `/api/v1/backends`; pre-existing `capabilities` are never overwritten, and
/// all other fields are left alone (idempotent by construction).
pub fn decorate_backends(value: &mut Value) {
    let rows: Option<&mut Vec<Value>> = match value {
        Value::Array(rows) => Some(rows),
        Value::Object(_) => value["backends"].as_array_mut(),
        _ => None,
    };
    if let Some(rows) = rows {
        for row in rows.iter_mut() {
            let Some(key) = row["key"].as_str().map(str::to_owned) else {
                continue;
            };
            let has_caps = row
                .as_object()
                .is_some_and(|object| object.contains_key("capabilities"));
            if has_caps {
                continue;
            }
            if let Some(object) = row.as_object_mut() {
                object.insert(
                    "capabilities".into(),
                    serde_json::to_value(capabilities_for(&key)).unwrap_or_else(|_| json!({})),
                );
            }
        }
    }
    // Also accept the keyed-object spelling (`{"backends":{"claude":{...}}}`).
    if let Some(object) = value.get_mut("backends").and_then(Value::as_object_mut) {
        for (key, row) in object.iter_mut() {
            if row
                .as_object()
                .is_some_and(|o| o.contains_key("capabilities"))
            {
                continue;
            }
            if let Some(row) = row.as_object_mut() {
                row.insert(
                    "capabilities".into(),
                    serde_json::to_value(capabilities_for(key)).unwrap_or_else(|_| json!({})),
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Capability keys expected to be true for each built-in backend.
    fn enabled(caps: &BackendCapabilities) -> Vec<&'static str> {
        BackendCapabilities::FIELDS
            .iter()
            .copied()
            .filter(|field| caps.get(field))
            .collect()
    }

    #[test]
    fn builtin_capability_sets_are_precise() {
        let structured = [
            "structured_acp",
            "headless",
            "ask_user_question",
            "plan_approval",
            "model_switch",
            "permission_switch",
            "resume",
            "worktree",
            "semantic_stream",
            "control_mode",
        ];
        let claude_family = [
            "headless",
            "ask_user_question",
            "plan_approval",
            "model_switch",
            "permission_switch",
            "resume",
            "worktree",
            "semantic_stream",
        ];
        let codex_family = [
            "headless",
            "model_switch",
            "permission_switch",
            "resume",
            "worktree",
            "semantic_stream",
        ];
        let menu_only = [
            "headless",
            "model_switch",
            "resume",
            "worktree",
            "semantic_stream",
        ];
        for (key, expected) in [
            ("codebuddy", structured.as_slice()),
            ("opencode", structured.as_slice()),
            ("claude", claude_family.as_slice()),
            ("claude-internal", claude_family.as_slice()),
            ("tclaude", claude_family.as_slice()),
            ("codex", codex_family.as_slice()),
            ("tcodex", codex_family.as_slice()),
            ("cursor", menu_only.as_slice()),
            ("kimi", menu_only.as_slice()),
        ] {
            assert_eq!(enabled(&capabilities_for(key)), expected, "{key}");
            assert_eq!(
                enabled(&capabilities_for(&key.to_ascii_uppercase())),
                expected,
                "{key} uppercase"
            );
        }
        assert!(capabilities_for("codebuddy").structured_acp);
        assert!(!capabilities_for("claude").structured_acp);
        assert!(!capabilities_for("codex").control_mode);
    }

    #[test]
    fn acp_configured_keys_are_structured_and_unknown_keys_are_conservative() {
        for key in ["acp_custom", "my-acp-agent", "acp", "ACP_BRIDGE"] {
            let caps = capabilities_for(key);
            assert!(caps.structured_acp, "{key}");
            assert!(caps.control_mode, "{key}");
            assert!(caps.model_switch, "{key}");
            assert!(!caps.resume, "{key}");
        }
        for key in [
            "", "unknown", "gemini", "amp", "copilot", "grok", "pi", "kiro", "droid",
        ] {
            assert_eq!(
                capabilities_for(key),
                BackendCapabilities::default(),
                "{key}"
            );
            assert!(enabled(&capabilities_for(key)).is_empty(), "{key}");
        }
    }

    #[test]
    fn capabilities_map_covers_every_key_once() {
        let keys = ["claude".to_string(), "claude".to_string(), "acp_foo".into()];
        let map = capabilities_map(&keys);
        assert_eq!(map.as_object().unwrap().len(), 2);
        assert_eq!(
            map["claude"],
            serde_json::to_value(capabilities_for("claude")).unwrap()
        );
        assert_eq!(map["acp_foo"]["structured_acp"], true);
        assert_eq!(capabilities_map(&[]), json!({}));
    }

    #[test]
    fn decorate_is_additive_preserves_fields_and_is_idempotent() {
        let mut value = json!({"backends":[
            {"key":"claude","display_name":"Claude","enabled":true,"capabilities":{"headless":true,"custom":1}},
            {"key":"codex","display_name":"Codex","enabled":true},
            {"key":"acp_custom","display_name":"ACP"},
            {"display_name":"no key"},
            "codebuddy"
        ],"home":"/srv/example"});
        let original = value.clone();
        decorate_backends(&mut value);
        let rows = value["backends"].as_array().unwrap();
        // Existing capabilities and other fields are untouched.
        assert_eq!(rows[0], original["backends"][0]);
        assert_eq!(rows[0]["capabilities"], json!({"headless":true,"custom":1}));
        assert_eq!(rows[1]["display_name"], "Codex");
        assert_eq!(rows[1]["capabilities"]["structured_acp"], false);
        assert_eq!(rows[1]["capabilities"]["permission_switch"], true);
        assert_eq!(rows[2]["capabilities"]["structured_acp"], true);
        assert!(!rows[3].as_object().unwrap().contains_key("capabilities"));
        assert_eq!(rows[4], "codebuddy");
        assert_eq!(value["home"], "/srv/example");
        let once = value.clone();
        decorate_backends(&mut value);
        assert_eq!(value, once);

        let mut array = json!([{"key":"kimi"},{"key":"unknown","capabilities":null}]);
        decorate_backends(&mut array);
        assert_eq!(array[0]["capabilities"]["semantic_stream"], true);
        assert_eq!(array[0]["capabilities"]["structured_acp"], false);
        assert_eq!(array[1]["capabilities"], Value::Null);
        let once = array.clone();
        decorate_backends(&mut array);
        assert_eq!(array, once);

        // Keyed-object spelling is also additive.
        let mut keyed = json!({"backends":{"claude":{"display_name":"Claude"}}});
        decorate_backends(&mut keyed);
        assert_eq!(
            keyed["backends"]["claude"]["capabilities"]["plan_approval"],
            true
        );
        assert_eq!(keyed["backends"]["claude"]["display_name"], "Claude");
    }
}
