//! Anti-regression guardrails for the `kode.json/v1` unified protocol stack.
//!
//! These are integration tests (not unit tests of the crate itself): they read
//! the workspace source tree through `CARGO_MANIFEST_DIR` so that
//! `cargo test -p kode-protocol` also protects the wire contract from being
//! silently rolled back in business crates, docs, and editor rules.

use std::fs;
use std::path::{Path, PathBuf};

fn kode_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .expect("kode workspace root resolves from CARGO_MANIFEST_DIR")
}

fn repo_root() -> PathBuf {
    kode_root()
        .join("..")
        .canonicalize()
        .expect("repository root resolves from kode root")
}

fn rust_files(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
        let Ok(entries) = fs::read_dir(dir) else { return };
        let mut entries: Vec<_> = entries.filter_map(Result::ok).collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let path = entry.path();
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if path.is_dir() {
                if name == "target" || name.starts_with('.') {
                    continue;
                }
                walk(&path, out);
            } else if path.extension().is_some_and(|ext| ext == "rs") {
                out.push(path);
            }
        }
    }
    walk(dir, &mut out);
    out
}

/// Production-only lines with their 1-based line numbers. Comment lines are
/// dropped so documentation about a forbidden pattern does not trip a guard,
/// and `#[cfg(test)]` modules are skipped by brace depth.
fn production_lines(path: &Path) -> Vec<(usize, String)> {
    let Ok(source) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let mut lines = Vec::new();
    let mut depth: isize = 0;
    let mut test_depth: Option<isize> = None;
    for (idx, raw) in source.lines().enumerate() {
        let trimmed = raw.trim();
        if trimmed.starts_with("//") {
            continue;
        }
        let code = raw.split("//").next().unwrap_or("").trim_end();
        let opens = code.matches('{').count() as isize;
        let closes = code.matches('}').count() as isize;
        let before = depth;
        depth += opens - closes;
        if let Some(start) = test_depth {
            if depth < start {
                test_depth = None;
            } else {
                continue;
            }
        }
        if trimmed.contains("#[cfg(test)]") {
            test_depth = Some(before);
            continue;
        }
        if code.trim().is_empty() {
            continue;
        }
        lines.push((idx + 1, code.to_string()));
    }
    lines
}

/// Test-only source files (included via `#[cfg(test)] mod ...` in their parent
/// module) never carry the attribute inside the file itself.
fn is_test_file(path: &Path) -> bool {
    path.file_stem()
        .and_then(|s| s.to_str())
        .is_some_and(|stem| stem == "tests" || stem.ends_with("_tests") || stem.ends_with("_test"))
}

fn relative(path: &Path) -> String {
    path.strip_prefix(repo_root())
        .unwrap_or(path)
        .to_string_lossy()
        .into_owned()
}

const RESYNC_MARKERS: &[&str] = &[
    "tracing::",
    "warn!",
    "debug!",
    "info!",
    "emit",
    "send",
    "publish",
    "on_lagged",
    "on_snapshot",
    "should_deliver",
];

fn is_silent_continue(code: &str) -> bool {
    let compact: String = code.chars().filter(|c| !c.is_whitespace()).collect();
    compact.contains("=>continue")
        || compact == "continue;"
        || compact == "continue"
        || compact == "{continue;}"
        || compact == "{continue}"
}

/// A `Lagged` arm is only allowed to `continue` when it first emits an
/// explicit resync signal (`stream-missed` / `tracing` / snapshot replay).
#[test]
fn no_silent_broadcast_lag_continue() {
    let root = kode_root();
    let mut files = rust_files(&root.join("crates"));
    files.extend(rust_files(&root.join("apps/gui/src-tauri/src")));
    assert!(!files.is_empty(), "guardrail must scan real Rust sources");

    let mut violations = Vec::new();
    for file in files {
        // Standalone integration/unit test files are test code by definition.
        if file.components().any(|c| c.as_os_str() == "tests") || is_test_file(&file) {
            continue;
        }
        let lines = production_lines(&file);
        for (i, (line_no, code)) in lines.iter().enumerate() {
            if !code.contains("RecvError::Lagged") {
                continue;
            }
            // Inspect only this match arm: stop at the next arm / closing brace
            // at the same indentation so unrelated arms cannot mask a silent
            // continue (or create a false positive).
            let arm_indent = code.len() - code.trim_start().len();
            let mut window = vec![code.as_str()];
            for (_, next) in lines.iter().skip(i + 1).take(40) {
                let indent = next.len() - next.trim_start().len();
                let compact = next.replace(' ', "");
                if indent <= arm_indent
                    && (next.contains("=>") || compact.starts_with('}') || compact.starts_with("},"))
                {
                    break;
                }
                window.push(next.as_str());
            }
            let silent = window.iter().enumerate().any(|(offset, c)| {
                offset > 0 && is_silent_continue(c)
            }) || is_silent_continue(code);
            if !silent {
                continue;
            }
            let has_resync = window
                .iter()
                .any(|c| RESYNC_MARKERS.iter().any(|marker| c.contains(marker)));
            if !has_resync {
                violations.push(format!("{}:{} — {}", relative(&file), line_no, code.trim()));
            }
        }
    }
    assert!(
        violations.is_empty(),
        "silent RecvError::Lagged => continue is forbidden by json-protocol-stack.md; \
         use StreamTracker + stream.missed + an explicit resync signal instead:\n{}",
        violations.join("\n")
    );
}

const CONTROL_LITERALS: &[&str] = &["\"stream.missed\"", "\"stream.heartbeat\"", "\"connection.hello\""];

#[test]
fn control_frames_use_shared_protocol_constants() {
    let root = kode_root();
    let mut files = Vec::new();
    for dir in [
        "crates/kode-bridge/src",
        "crates/kode-relay/src",
        "crates/kode-sync-server/src",
        "crates/kode-engine/src",
        "apps/gui/src-tauri/src",
    ] {
        files.extend(rust_files(&root.join(dir)));
    }
    let mut violations = Vec::new();
    for file in files {
        if is_test_file(&file) {
            continue;
        }
        for (line_no, code) in production_lines(&file) {
            if CONTROL_LITERALS.iter().any(|literal| code.contains(literal)) {
                violations.push(format!("{}:{} — {}", relative(&file), line_no, code.trim()));
            }
        }
    }
    assert!(
        violations.is_empty(),
        "hand-written control frame literals are forbidden; use \
         kode_protocol::{{STREAM_MISSED_EVENT, STREAM_HEARTBEAT_EVENT, CONNECTION_HELLO_EVENT}}:\n{}",
        violations.join("\n")
    );

    // ...and the shared constants must stay stable on the wire.
    assert_eq!(kode_protocol::STREAM_MISSED_EVENT, "stream.missed");
    assert_eq!(kode_protocol::STREAM_HEARTBEAT_EVENT, "stream.heartbeat");
    assert_eq!(kode_protocol::CONNECTION_HELLO_EVENT, "connection.hello");
}

#[test]
fn docs_rules_and_symlinks_stay_in_sync() {
    let root = kode_root();
    let repo = repo_root();
    let codebuddy = fs::read_to_string(root.join("CODEBUDDY.md")).expect("CODEBUDDY.md exists");
    assert!(
        codebuddy.contains("json-protocol-stack.md"),
        "CODEBUDDY.md must point at the L1/L2 authority"
    );
    for required in [
        "crates/kode-protocol",
        "ProtocolCatalog",
        "RecvError::Lagged",
        "after_seq",
        "StreamTracker",
        "legacy_fallback",
    ] {
        assert!(codebuddy.contains(required), "CODEBUDDY.md missing rule: {required}");
    }

    for name in [
        "remote-protocol.md",
        "cloud-sync-protocol.md",
        "account-relay-protocol.md",
    ] {
        let text = fs::read_to_string(root.join(".specops/specs").join(name))
            .unwrap_or_else(|e| panic!("{name} exists: {e}"));
        assert!(
            text.contains("json-protocol-stack.md"),
            "{name} must declare json-protocol-stack.md as its L1/L2 authority"
        );
        assert!(text.contains("crates/kode-protocol"), "{name} missing crate authority");
    }

    let stack = fs::read_to_string(root.join(".specops/specs/json-protocol-stack.md"))
        .expect("protocol stack spec exists");
    assert_eq!(stack.lines().next(), Some("---"), "missing frontmatter delimiter");
    for key in [
        "schema_version: 1",
        "id: protocol/json-stack",
        "kind: spec",
        "status: active",
        "verifies:",
        "paths:",
    ] {
        assert!(stack.contains(key), "frontmatter missing {key}");
    }
    assert!(stack.contains("旧兼容路径观测、退役条件与存量数据"));

    let rule = fs::read_to_string(repo.join(".cursor/rules/kode-json-protocol.mdc"))
        .expect(".cursor/rules/kode-json-protocol.mdc exists");
    assert!(rule.contains("alwaysApply: false"));
    for glob in [
        "kode/crates/**",
        "kode/apps/**",
        "kode/integrations/**",
        "kode/packages/**",
    ] {
        assert!(rule.contains(glob), "cursor rule missing glob {glob}");
    }

    // AGENTS.md / CLAUDE.md are relative symlinks to CODEBUDDY.md: never
    // replace them with divergent copies.
    for name in ["AGENTS.md", "CLAUDE.md"] {
        let path = root.join(name);
        let meta = fs::symlink_metadata(&path).unwrap_or_else(|e| panic!("{name} exists: {e}"));
        // Git for Windows with core.symlinks=false writes the literal link target.
        if cfg!(windows) && meta.is_file() {
            assert_eq!(fs::read(&path).unwrap(), b"CODEBUDDY.md");
            let entry = std::process::Command::new("git")
                .current_dir(&root)
                .args(["ls-files", "--stage", "--", name])
                .output()
                .expect("check tracked symlink mode");
            assert!(entry.status.success() && entry.stdout.starts_with(b"120000 "), "{name} must be tracked as a symlink");
            continue;
        }
        assert!(meta.file_type().is_symlink(), "{name} must stay a symlink");
        assert_eq!(
            fs::read_link(&path).unwrap(),
            PathBuf::from("CODEBUDDY.md"),
            "{name} must point at CODEBUDDY.md"
        );
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            codebuddy,
            "{name} content must resolve to CODEBUDDY.md"
        );
    }
}

#[test]
fn legacy_fallback_observation_markers_are_present() {
    let root = kode_root();
    for (file, marker) in [
        ("crates/kode-bridge/src/lib.rs", "history.timestamp_cursor"),
        ("crates/kode-bridge/src/messaging/link.rs", "peer_link.directory_keepalive"),
        ("crates/kode-relay/src/tenant.rs", "agent_envelope.without_seq"),
        ("crates/kode-sync-server/src/lib.rs", "agent_envelope.without_seq"),
        (
            "crates/kode-engine/src/transport/remote.rs",
            "remote_history.from_only",
        ),
        (
            "crates/kode-engine/src/transport/remote.rs",
            "remote_stream.without_seq",
        ),
    ] {
        let text = fs::read_to_string(root.join(file)).unwrap_or_else(|e| panic!("{file}: {e}"));
        assert!(
            text.contains(&format!("legacy_fallback = \"{marker}\"")),
            "{file} must observe its legacy branch as legacy_fallback = \"{marker}\""
        );
    }
}
