//! Detection for processes that were launched by Kode.
//!
//! MCP and hook registrations live in backend user configuration for compatibility,
//! so presence in that configuration is not proof that the current CLI belongs to
//! Kode. Kode's session launcher supplies both values below to the owned process.

#[path = "project_identity.rs"]
pub mod project_identity;
pub use project_identity::project_scope;

/// Shared memory root for short-lived hook processes (no GUI handle available).
pub fn project_scope_root() -> std::path::PathBuf {
    std::env::var_os("KODE_MEMORY_ROOT")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".kode-memory"))
}

/// True when the current process belongs to a Kode-managed CLI session.
pub fn is_active(expected_backend: Option<&str>) -> bool {
    is_active_values(
        std::env::var("KODE_HOST").ok().as_deref(),
        std::env::var("KODE_SESSION_ID").ok().as_deref(),
        std::env::var("KODE_BACKEND_KEY").ok().as_deref(),
        expected_backend,
    )
}

/// Return the actual backend only for a Kode-owned session in one of the families.
pub fn active_backend_for(families: &[&str]) -> Option<String> {
    let host = std::env::var("KODE_HOST").ok();
    let session = std::env::var("KODE_SESSION_ID").ok();
    let key = std::env::var("KODE_BACKEND_KEY").ok();
    match std::env::var("KODE_BACKEND_PROTOCOL") {
        Ok(protocol) => key.filter(|key| {
            is_active_values(host.as_deref(), session.as_deref(), Some(key), None)
                && families
                    .iter()
                    .any(|family| backend_matches(family, &protocol))
        }),
        Err(_) => active_backend_for_values(
            host.as_deref(),
            session.as_deref(),
            key.as_deref(),
            families,
        )
        .map(str::to_owned),
    }
}

pub(crate) fn active_backend_for_values<'a>(
    host: Option<&str>,
    session_id: Option<&str>,
    backend_key: Option<&'a str>,
    families: &[&str],
) -> Option<&'a str> {
    if !is_active_values(host, session_id, backend_key, None) {
        return None;
    }
    backend_key.filter(|backend| {
        families
            .iter()
            .any(|family| backend_matches(family, backend))
    })
}

fn is_active_values(
    host: Option<&str>,
    session_id: Option<&str>,
    backend_key: Option<&str>,
    expected_backend: Option<&str>,
) -> bool {
    if host != Some("1") {
        return false;
    }
    let Some(session_id) = session_id.filter(|value| !value.trim().is_empty()) else {
        return false;
    };
    let Some(backend_key) = backend_key.filter(|value| !value.trim().is_empty()) else {
        return false;
    };
    let _ = session_id;
    expected_backend.is_none_or(|expected| backend_matches(expected, backend_key))
}

/// Backend keys belong to a CLI family by case-insensitive suffix, so wrappers
/// (`tcodex`, `tclaude`) and shared Agent keys (`builtin-codex`) need no list.
pub fn backend_matches(family: &str, key: &str) -> bool {
    let family = family.trim().to_ascii_lowercase();
    let key = key.trim().to_ascii_lowercase();
    !family.is_empty()
        && (key.ends_with(&family) || (family == "claude" && key.ends_with("claude-internal")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn external_cli_is_inactive() {
        assert!(!is_active_values(None, None, None, None));
        assert!(!is_active_values(None, Some("42"), Some("codex"), None));
        assert!(!is_active_values(Some("1"), Some("42"), None, None));
    }

    #[test]
    fn family_detection_preserves_backend_identity_and_requires_ownership() {
        let allowed = &["codex"];
        for backend in ["codex", "tcodex"] {
            assert_eq!(
                active_backend_for_values(Some("1"), Some("42"), Some(backend), allowed),
                Some(backend)
            );
            assert_eq!(
                active_backend_for_values(None, Some("42"), Some(backend), allowed),
                None
            );
            assert_eq!(
                active_backend_for_values(Some("1"), Some(" "), Some(backend), allowed),
                None
            );
        }
        for backend in ["builtin-codex", "custom-codex", "Codex"] {
            assert_eq!(
                active_backend_for_values(Some("1"), Some("42"), Some(backend), allowed),
                Some(backend)
            );
        }
        for backend in ["claude", "codex-wrapper", "unknown", " "] {
            assert_eq!(
                active_backend_for_values(Some("1"), Some("42"), Some(backend), allowed),
                None
            );
        }
        // Family-level checks accept tcodex while the allowlist above returns
        // its exact identity for authorship and independent hook storage.
        assert!(is_active_values(
            Some("1"),
            Some("42"),
            Some("tcodex"),
            Some("codex")
        ));
    }

    #[test]
    fn kode_session_requires_matching_backend_when_requested() {
        assert!(is_active_values(Some("1"), Some("42"), Some("codex"), None));
        assert!(is_active_values(
            Some("1"),
            Some("42"),
            Some("codex"),
            Some("codex")
        ));
        assert!(!is_active_values(
            Some("1"),
            Some("42"),
            Some("claude"),
            Some("codex")
        ));
        assert!(is_active_values(
            Some("1"),
            Some("42"),
            Some("tcodex"),
            Some("codex")
        ));
        assert!(is_active_values(
            Some("1"),
            Some("42"),
            Some("tclaude"),
            Some("claude")
        ));
        assert!(is_active_values(
            Some("1"),
            Some("42"),
            Some("unknown"),
            None
        ));
        assert!(!is_active_values(
            Some("1"),
            Some("  "),
            Some("codex"),
            None
        ));
    }
}

/// Whether this GUI backend has migrated from the legacy memory-only MCP to
/// Kode's session-scoped backend services. Other CLI hosts stay unaffected.
pub fn uses_shared_services(backend: &str) -> bool {
    registered_backends().iter().any(|key| key == backend)
}

pub fn registered_backends() -> Vec<String> {
    let Some(root) = runtime_dir() else {
        return vec![];
    };
    read_settings(&root.join("shared-mcp.json"))
        .get("backends")
        .and_then(|keys| serde_json::from_value(keys.clone()).ok())
        .unwrap_or_default()
}

pub fn runtime_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("KODE_WORKBENCH_CONNECTION")
        .and_then(|p| std::path::PathBuf::from(p).parent().map(|p| p.to_owned()))
        .or_else(|| dirs::config_dir().map(|p| p.join("kode")))
}

fn read_settings(path: &std::path::Path) -> serde_json::Value {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

/// Re-read for every request so rollback does not require a host restart.
pub fn memory_workspace_inheritance() -> bool {
    workspace_inheritance_enabled(&runtime_settings())
}

fn workspace_inheritance_enabled(settings: &serde_json::Value) -> bool {
    settings["memory_workspace_inheritance"] == true
}

fn runtime_settings() -> serde_json::Value {
    runtime_dir()
        .map(|p| read_settings(&p.join("memory-runtime.json")))
        .unwrap_or_default()
}

pub fn lock_runtime(root: &std::path::Path) -> anyhow::Result<std::fs::File> {
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .read(true)
        .open(root.join("shared-mcp.lock"))?;
    fs2::FileExt::lock_exclusive(&file)?;
    Ok(file)
}

pub fn rollback(root: &std::path::Path, backend: &str) -> anyhow::Result<()> {
    let _lock = lock_runtime(root)?;
    for (file, field) in [
        ("memory-runtime.json", "shared_services_default"),
        ("memory-runtime.json", "shared_services_shadow"),
        ("shared-mcp.json", "backends"),
    ] {
        let path = root.join(file);
        if !path.try_exists()? {
            continue;
        }
        let mut doc: serde_json::Value = serde_json::from_slice(&std::fs::read(&path)?)?;
        let Some(keys) = doc[field].as_array_mut() else {
            continue;
        };
        let count = keys.len();
        keys.retain(|k| k != backend);
        if keys.len() == count {
            continue;
        }
        let mut tmp = tempfile::NamedTempFile::new_in(root)?;
        serde_json::to_writer(&mut tmp, &doc)?;
        tmp.persist(path)?;
    }
    Ok(())
}

pub fn offline_enabled() -> bool {
    runtime_settings()["shared_services_offline_fallback"] != false
}

pub fn shadow_enabled(backend: &str) -> bool {
    runtime_settings()["shared_services_shadow"]
        .as_array()
        .is_some_and(|keys| keys.iter().any(|k| k == backend))
}

pub fn shared_defaults() -> Vec<String> {
    serde_json::from_value(runtime_settings()["shared_services_default"].clone())
        .unwrap_or_default()
}

pub fn event(kind: &str, mut fields: serde_json::Value) {
    use std::io::Write;
    if cfg!(test) || (kind != "drift_detected" && !is_active(None)) {
        return;
    }
    fields["ts"] = serde_json::json!(std::time::UNIX_EPOCH
        .elapsed()
        .unwrap_or_default()
        .as_secs());
    fields["kind"] = kind.into();
    if fields.get("backend").is_none() {
        fields["backend"] = std::env::var("KODE_BACKEND_KEY").unwrap_or_default().into();
    }
    let dir = project_scope_root().join(".kode");
    if !dir.is_dir() && std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("metrics.jsonl"))
    {
        let _ = file.write_all(format!("{fields}\n").as_bytes());
    }
}

pub fn health(bridge_ok: bool) -> serde_json::Value {
    use std::io::{BufRead, BufReader};
    let mut samples = Vec::new();
    let mut fallback = 0;
    let mut drift = 0;
    let since = std::time::UNIX_EPOCH
        .elapsed()
        .unwrap_or_default()
        .as_secs()
        .saturating_sub(86400);
    if let Ok(file) = std::fs::File::open(project_scope_root().join(".kode/metrics.jsonl")) {
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            let Ok(row) = serde_json::from_str::<serde_json::Value>(&line) else {
                continue;
            };
            if row["ts"].as_u64().unwrap_or_default() < since {
                continue;
            }
            match row["kind"].as_str() {
                Some("mcp_rtt_ms") => samples.extend(row["ms"].as_u64()),
                Some("mcp_transport_fallback") => fallback += 1,
                Some("drift_detected") => drift += 1,
                _ => {}
            }
        }
    }
    samples.sort_unstable();
    let p95 = samples.get((samples.len() * 95).div_ceil(100).saturating_sub(1));
    let shared = std::env::var("KODE_BACKEND_KEY").map_or_else(
        |_| !registered_backends().is_empty(),
        |key| uses_shared_services(&key),
    );
    serde_json::json!({"mode":if shared {"shared-services"} else {"standalone"},
        "bridge_ok":bridge_ok,"fallback_count_24h":fallback,"drift_count":drift,"p95_rtt_ms":p95})
}

#[cfg(test)]
mod runtime_tests {
    use super::*;

    #[test]
    fn workspace_inheritance_is_opt_in_and_reversible() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("memory-runtime.json");
        assert!(!workspace_inheritance_enabled(&read_settings(&path)));
        for (value, expected) in [("null", false), ("true", true), ("false", false), ("true", true)] {
            std::fs::write(&path, format!(r#"{{"memory_workspace_inheritance":{value}}}"#)).unwrap();
            assert_eq!(workspace_inheritance_enabled(&read_settings(&path)), expected);
        }
    }

    #[test]
    fn rollback_is_scoped_idempotent_and_preserves_operator_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let flags = tmp.path().join("memory-runtime.json");
        let marker = tmp.path().join("shared-mcp.json");
        std::fs::write(
            &flags,
            r#"{"shared_services_default":["a","b"],"other":true}"#,
        )
        .unwrap();
        std::fs::write(&marker, r#"{"backends":["a","b"]}"#).unwrap();
        for _ in 0..2 {
            rollback(tmp.path(), "a").unwrap();
        }
        assert_eq!(
            read_settings(&flags),
            serde_json::json!({"shared_services_default":["b"],"other":true})
        );
        assert_eq!(read_settings(&marker)["backends"], serde_json::json!(["b"]));
    }
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(untagged)]
pub enum DigestOverride {
    Enabled(bool),
    Backends(Vec<String>),
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AutoDigest {
    pub enabled: bool,
    #[serde(default)]
    pub content_language: Option<String>,
    #[serde(default = "default_true")]
    pub on_child_report: bool,
    #[serde(default, skip_serializing)]
    pub backends: Vec<String>,
    pub bot_overrides: std::collections::BTreeMap<String, DigestOverride>,
    pub max_daily_proposals: u8,
    pub idle_minutes: u16,
}

fn default_true() -> bool { true }

pub fn normalize_locale(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('\u{feff}').replace('_', "-");
    if trimmed.is_empty() || trimmed.len() > 35 {
        return None;
    }
    let mut parts = trimmed.split('-');
    let language = parts.next()?.to_ascii_lowercase();
    if !(2..=3).contains(&language.len()) || !language.bytes().all(|byte| byte.is_ascii_lowercase()) {
        return None;
    }
    let mut normalized = vec![language];
    for part in parts {
        if !(2..=8).contains(&part.len()) || !part.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
            return None;
        }
        if part.len() == 4 && part.bytes().all(|byte| byte.is_ascii_alphabetic()) {
            let mut chars = part.chars();
            let first = chars.next()?.to_ascii_uppercase();
            normalized.push(format!("{first}{}", chars.as_str().to_ascii_lowercase()));
        } else if part.len() == 2 && part.bytes().all(|byte| byte.is_ascii_alphabetic()) {
            normalized.push(part.to_ascii_uppercase());
        } else {
            normalized.push(part.to_ascii_lowercase());
        }
    }
    Some(normalized.join("-"))
}

pub fn valid_locale(value: &str) -> bool {
    normalize_locale(value).is_some()
}

pub fn kode_locale() -> Option<String> {
    runtime_settings()["kode_locale"].as_str().and_then(normalize_locale)
}

pub fn save_kode_locale(locale: Option<&str>) -> anyhow::Result<()> {
    let normalized = match locale {
        Some(raw) => Some(normalize_locale(raw).ok_or_else(|| anyhow::anyhow!("Invalid Kode locale"))?),
        None => None,
    };
    update_runtime_settings(|doc| {
        let value = serde_json::json!(normalized);
        if doc["kode_locale"] == value {
            return Ok(false);
        }
        doc["kode_locale"] = value;
        Ok(true)
    })
}

fn update_runtime_settings(
    update: impl FnOnce(&mut serde_json::Value) -> anyhow::Result<bool>,
) -> anyhow::Result<()> {
    let root = runtime_dir().ok_or_else(|| anyhow::anyhow!("Missing runtime directory"))?;
    std::fs::create_dir_all(&root)?;
    let _guard = lock_runtime(&root)?;
    let file = root.join("memory-runtime.json");
    let mut doc = if file.try_exists()? {
        serde_json::from_slice(&std::fs::read(&file)?)?
    } else { serde_json::json!({}) };
    anyhow::ensure!(doc.is_object(), "Invalid runtime settings");
    if update(&mut doc)? {
        crate::store::atomic_write(&file.with_extension("digest.tmp"), &file, &serde_json::to_string_pretty(&doc)?)?;
    }
    Ok(())
}

impl Default for AutoDigest {
    fn default() -> Self {
        Self { enabled: false, content_language: None, on_child_report: true, backends: vec![], bot_overrides: Default::default(), max_daily_proposals: 12, idle_minutes: 10 }
    }
}

impl AutoDigest {
    pub fn allows(&self, bot: Option<&str>, _backend: &str) -> bool {
        self.enabled
            && match bot.and_then(|id| self.bot_overrides.get(id)) {
                Some(DigestOverride::Enabled(value)) => *value,
                Some(DigestOverride::Backends(list)) => !list.is_empty(),
                None => true,
            }
    }

    pub fn content_locale(&self) -> Option<String> {
        self.resolve_content_locale(kode_locale, legacy_locale, sys_locale::get_locale)
    }

    fn resolve_content_locale(
        &self,
        synced: impl FnOnce() -> Option<String>,
        legacy: impl FnOnce() -> Option<String>,
        system: impl FnOnce() -> Option<String>,
    ) -> Option<String> {
        self.content_language.as_deref().and_then(normalize_locale)
            .or_else(synced)
            .or_else(legacy)
            .or_else(|| system().and_then(|value| normalize_locale(&value)))
    }

    fn valid(&self) -> bool {
        self.content_language.as_deref().is_none_or(valid_locale)
            && (1..=50).contains(&self.max_daily_proposals)
            && (1..=1440).contains(&self.idle_minutes)
            && self.bot_overrides.keys().all(|k| !k.is_empty() && k.len() <= 128)
    }

    pub fn load() -> Self {
        Self::from_runtime_value(runtime_settings()["auto_digest"].take())
    }

    fn from_runtime_value(value: serde_json::Value) -> Self {
        let legacy = value.get("backends").is_some();
        let mut config = serde_json::from_value::<Self>(value)
            .ok().filter(Self::valid).unwrap_or_default();
        if legacy && config.max_daily_proposals == 4 {
            config.max_daily_proposals = Self::default().max_daily_proposals;
        }
        config
    }

    pub fn save(&self) -> anyhow::Result<()> {
        anyhow::ensure!(self.valid(), "Invalid auto digest settings");
        let mut config = self.clone();
        config.content_language = config.content_language.as_deref().and_then(normalize_locale);
        for value in config.bot_overrides.values_mut() {
            if let DigestOverride::Backends(backends) = value {
                *value = DigestOverride::Enabled(!backends.is_empty());
            }
        }
        update_runtime_settings(|doc| {
            doc["auto_digest"] = serde_json::to_value(config)?;
            Ok(true)
        })
    }
}

fn legacy_locale() -> Option<String> {
    let path = std::env::var_os("KODE_GUI_STATE_PATH")
        .map(std::path::PathBuf::from)
        .or_else(|| dirs::config_dir().map(|dir| dir.join("kode/state.json")));
    let state = path.map(|path| read_settings(&path)).unwrap_or_default();
    state["locale"].as_str().and_then(normalize_locale)
}

#[cfg(test)]
mod auto_digest_tests {
    use super::*;

    #[test]
    fn synced_locale_persists_and_updates_mcp_tools() {
        const FIXTURE: &str = "KODE_TEST_MEMORY_LOCALE_ROOT";
        let Some(root) = std::env::var_os(FIXTURE) else {
            let root = tempfile::tempdir().unwrap();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "runtime_context::auto_digest_tests::synced_locale_persists_and_updates_mcp_tools"])
                .env(FIXTURE, root.path())
                .env("KODE_WORKBENCH_CONNECTION", root.path().join("connection.json"))
                .env("KODE_GUI_STATE_PATH", root.path().join("state.json"))
                .output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stdout));
            return;
        };
        for locale in ["zh", "zh-CN", "zh-Hans", "en", "ja", "pt-BR", "ZH-CN", "zh_cn", "zh-hans"] {
            assert!(valid_locale(locale), "{locale}");
        }
        assert!(save_kode_locale(Some("bad/locale")).is_err());
        let root = std::path::PathBuf::from(root);
        std::fs::write(root.join("state.json"), r#"{"locale":"ja"}"#).unwrap();
        let config = AutoDigest { enabled: true, ..Default::default() };
        config.save().unwrap();
        assert_eq!(config.content_locale().as_deref(), Some("ja"));
        save_kode_locale(Some("zh_cn")).unwrap();
        assert_eq!(kode_locale().as_deref(), Some("zh-CN"));
        let runtime_file = root.join("memory-runtime.json");
        let modified = std::fs::metadata(&runtime_file).unwrap().modified().unwrap();
        save_kode_locale(Some("  ZH-CN  ")).unwrap();
        assert_eq!(std::fs::metadata(&runtime_file).unwrap().modified().unwrap(), modified);
        for locale in ["en", "zh-CN"] {
            save_kode_locale(Some(locale)).unwrap();
            assert_eq!(kode_locale().as_deref(), Some(locale));
            assert!(AutoDigest::load().enabled);
            let tool = crate::mcp_server::localized_tool_specs().into_iter()
                .find(|tool| tool["name"] == "memory_propose").unwrap();
            for field in ["rule", "why", "how", "title", "rationale", "evidence"] {
                assert!(tool["inputSchema"]["properties"][field]["description"]
                    .as_str().unwrap().contains(&format!("Write in locale {locale}. Preserve identifiers and links.")));
            }
        }
        save_kode_locale(None).unwrap();
        assert_eq!(kode_locale(), None);
        assert_eq!(config.content_locale().as_deref(), Some("ja"));
    }

    #[test]
    fn normalize_locale_matches_frontend_bcp47_rules() {
        for (input, expected) in [
            ("ZH-CN", "zh-CN"),
            ("zh_cn", "zh-CN"),
            ("zh-hans", "zh-Hans"),
            ("pt-br", "pt-BR"),
            ("zh-Hans-CN", "zh-Hans-CN"),
            ("es-419", "es-419"),
            ("  zh_HANS_cn  ", "zh-Hans-CN"),
            ("EN_us_POSIX", "en-US-posix"),
        ] {
            assert_eq!(normalize_locale(input).as_deref(), Some(expected), "input={input:?}");
            assert!(valid_locale(input), "valid_locale({input:?})");
        }
        let too_long = format!("en-{}", "a".repeat(33));
        for invalid in [
            "",
            "   ",
            "e",
            "engl",
            "12",
            "zh-c",
            "zh-123456789",
            "zh--CN",
            "-zh",
            "zh-CN-",
            "zh/CN",
            "zh-CN;drop",
            "zh-汉",
            too_long.as_str(),
        ] {
            assert_eq!(normalize_locale(invalid), None, "invalid={invalid:?}");
            assert!(!valid_locale(invalid), "valid_locale({invalid:?})");
        }
    }

    #[test]
    fn content_language_follows_current_locale_and_migrates_missing_field() {
        let mut old = serde_json::to_value(AutoDigest::default()).unwrap();
        old.as_object_mut().unwrap().remove("content_language");
        let mut config = AutoDigest::from_runtime_value(old);
        let synced = || Some("zh-CN".into());
        let legacy = || Some("en".into());
        let system = || Some("pt-BR".into());
        assert_eq!(config.resolve_content_locale(|| None, || None, system).as_deref(), Some("pt-BR"));
        assert_eq!(config.resolve_content_locale(|| None, legacy, system).as_deref(), Some("en"));
        assert_eq!(config.resolve_content_locale(synced, legacy, system).as_deref(), Some("zh-CN"));
        config.content_language = Some("ja".into());
        assert_eq!(config.resolve_content_locale(synced, legacy, system).as_deref(), Some("ja"));
    }

    #[test]
    fn rolling_quota_range_and_default() {
        assert_eq!(AutoDigest::default().max_daily_proposals, 12);
        for (max_daily_proposals, valid) in [(0, false), (1, true), (50, true), (51, false)] {
            assert_eq!(AutoDigest { max_daily_proposals, ..Default::default() }.valid(), valid);
        }
    }

    #[test]
    fn migrates_only_the_legacy_quota_default() {
        for (legacy, quota, expected) in [(true, 4, 12), (true, 7, 7), (false, 4, 4)] {
            let mut value = serde_json::to_value(AutoDigest {
                enabled: true,
                max_daily_proposals: quota,
                ..Default::default()
            }).unwrap();
            if legacy {
                value["backends"] = serde_json::json!([]);
            }
            let config = AutoDigest::from_runtime_value(value);
            assert!(config.enabled);
            assert_eq!(config.max_daily_proposals, expected);
        }
    }

    #[test]
    fn legacy_backend_lists_become_boolean_overrides_for_every_backend() {
        let settings: AutoDigest = serde_json::from_value(serde_json::json!({
            "enabled": true,
            "backends": ["claude"],
            "bot_overrides": {"off": [], "on": ["codebuddy"], "disabled": false},
            "max_daily_proposals": 12,
            "idle_minutes": 1440
        })).unwrap();
        assert!(settings.valid());
        assert!(settings.on_child_report);
        for backend in ["claude", "codebuddy", "codex", "antigravity", "cursor", "dsh", "custom"] {
            assert!(settings.allows(None, backend));
            assert!(settings.allows(Some("on"), backend));
            assert!(!settings.allows(Some("off"), backend));
            assert!(!settings.allows(Some("disabled"), backend));
        }
        assert!(serde_json::to_value(&settings).unwrap().get("backends").is_none());
    }
}
