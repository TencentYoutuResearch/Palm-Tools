//! Local PA documents. All read/modify/write operations use the approval gate,
//! shared with revision rollback. Never derive a filename from an unchecked URI.
use super::{
    bot_prompt,
    ext::{self, schedule::Cron, Error},
    Hub,
};
use crate::{
    avatar_assets::{DEFAULT_PA_AVATAR, DEFAULT_PA_NAME, LEGACY_DEFAULT_PA_NAME},
    now_ms, Ctx,
};
use axum::{
    extract::OriginalUri,
    http::{Method, StatusCode},
    Extension, Json,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};
pub(super) type Result<T> = std::result::Result<T, Error>;
pub(super) fn bad(s: impl ToString) -> Error {
    Error(StatusCode::BAD_REQUEST, s.to_string())
}
pub(super) fn io(s: impl ToString) -> Error {
    Error(StatusCode::INTERNAL_SERVER_ERROR, s.to_string())
}
pub(super) fn hash(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}
use kode_relay_protocol::{PERSONA_END as END, PERSONA_RULES as RULES, PERSONA_START as START};
pub(super) fn managed(text: &str) -> String {
    let mut rest = text.to_owned();
    let markers: Vec<_> = text
        .match_indices("<!-- kode:pa-persona:")
        .filter(|(i, _)| *i == 0 || text.as_bytes()[i - 1] == b'\n')
        .filter_map(|(i, _)| {
            let l = text[i..].lines().next()?;
            matches!(l, START | END).then_some((i, l))
        })
        .collect();
    if let [(i, START), (j, END)] = markers.as_slice() {
        rest.replace_range(*i..*j + END.len(), "");
    } else if text.starts_with(&format!("{START}\n{RULES}\n{END}\n")) {
        return text.to_owned();
    }
    format!("{START}\n{RULES}\n{END}\n{}", rest.trim_start_matches('\n'))
}
pub(super) fn read(dir: &Path, name: &str) -> Result<String> {
    bot_prompt::read_safe_rule_file(dir, dir, name)
        .map_err(io)?
        .ok_or_else(|| Error(StatusCode::NOT_FOUND, name.into()))
}
pub(super) fn write(dir: &Path, name: &str, text: &str) -> Result<()> {
    bot_prompt::write_if_changed_atomic(dir, name, text, None).map_err(io)?;
    Ok(())
}
const AVATAR_DEFAULT_MIGRATED: &str = "avatar_default_migrated";
const NAME_DEFAULT_MIGRATED: &str = "name_default_migrated";
fn migrate_default_avatar(c: &mut Value) -> bool {
    if c.get(AVATAR_DEFAULT_MIGRATED).and_then(Value::as_bool) == Some(true) {
        return false;
    }
    let needs_default = match c.get("avatar") {
        None | Some(Value::Null) => true,
        Some(Value::String(s)) => s.trim().is_empty(),
        Some(_) => false,
    };
    if needs_default {
        c["avatar"] = json!(DEFAULT_PA_AVATAR);
    }
    c[AVATAR_DEFAULT_MIGRATED] = json!(true);
    true
}
fn migrate_default_name(c: &mut Value) -> bool {
    if c.get(NAME_DEFAULT_MIGRATED).and_then(Value::as_bool) == Some(true) {
        return false;
    }
    let needs_default = match c.get("name") {
        None | Some(Value::Null) => true,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            trimmed.is_empty() || trimmed == LEGACY_DEFAULT_PA_NAME
        }
        Some(_) => false,
    };
    if needs_default {
        c["name"] = json!(DEFAULT_PA_NAME);
    }
    c[NAME_DEFAULT_MIGRATED] = json!(true);
    true
}
fn seed(dir: &Path, name: &str, text: &str) -> Result<()> {
    if !dir.join(name).try_exists().map_err(io)? {
        write(dir, name, text)?
    }
    Ok(())
}
pub(super) fn internal_path(path: &Path) -> bool {
    path.ancestors().any(|p| p.ends_with(".kode/pa"))
        || std::env::var_os("KODE_PA_HOME").filter(|v| !v.is_empty()).is_some_and(|p| path.starts_with(p))
}

pub(super) fn refresh_rules(hub: &Hub) {
    if let Err(error) = ensure_pa_home(hub) {
        tracing::warn!(reason = %error.1, "PA rule refresh failed");
    }
}

pub(super) fn sync_rules(dir: &Path, hub: &Hub) -> Result<()> {
    let legacy = managed(&read(dir, "AGENT.md")?);
    let current = bot_prompt::read_safe_rule_file(dir, dir, "AGENTS.md").map_err(io)?;
    // Preserve any native instructions that predate the managed mirror.
    const BEGIN: &str = "<!-- kode:pa-rules:start -->";
    const END_RULES: &str = "<!-- kode:pa-rules:end -->";
    let original = current.as_deref().unwrap_or_default();
    let (prefix, suffix) = original.split_once(BEGIN)
        .and_then(|(before, body)| body.split_once(END_RULES).map(|(_, after)| (before, after)))
        .unwrap_or(("", original));
    let c = config(dir)?;
    let sop = read(dir, "SOP.md")?;
    let policies = ext::pa_proxy::project(hub, &sop)?;
    let mut roster = super::bots::roster(hub)?.1.bots.into_iter().map(|b| (b.id,b.name)).collect::<Vec<_>>();
    roster.sort();
    let settings = json!({"decision_policy":policies,"partners":roster,
        "proxy_enabled":c["proxy_enabled"],"default_autonomy_cap":c["default_autonomy_cap"],"auto_drive_level": c["auto_drive_level"],
        "auto_audit_on_delivery": c["auto_audit_on_delivery"], "audit_github_prs": c["audit_github_prs"]});
    let rules = format!("{}\n{legacy}\n{settings}\n# SOP\n{sop}", super::pa_local::CHIEF_RULES)
        .replace(BEGIN, "&lt;!-- kode:pa-rules:start -->").replace(END_RULES, "&lt;!-- kode:pa-rules:end -->");
    if rules.len() > 512 * 1024 { return Err(bad("PA rules exceed 512 KiB")); }
    let next = format!("{prefix}{BEGIN}\n{rules}\n{END_RULES}{suffix}");
    bot_prompt::write_if_changed_atomic(dir, "AGENTS.md", &next, current.as_deref()).map_err(io)?;
    let claude = bot_prompt::read_safe_rule_file(dir, dir, "CLAUDE.md").map_err(io)?.unwrap_or_default();
    if !claude.lines().any(|line| line.trim() == "@AGENTS.md") {
        write(dir, "CLAUDE.md", &format!("@AGENTS.md\n{claude}"))?;
    }
    Ok(())
}

pub(super) fn home_path(hub: &Hub) -> Result<PathBuf> {
    home_for_database(&hub.config.database)
}

fn home_for_database(database: &Path) -> Result<PathBuf> {
    let base = database
        .parent()
        .ok_or_else(|| io("missing workbench directory"))?;
    let root = std::env::var_os("KODE_PA_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            if !cfg!(test)
                && [dirs::data_dir(), dirs::config_dir()]
                    .into_iter()
                    .flatten()
                    .any(|d| base == d.join("kode"))
            {
                if let Some(home) = dirs::home_dir() {
                    return home.join(".kode/pa");
                }
            }
            base.join("pa")
        });
    if fs::symlink_metadata(&root).is_ok_and(|m| m.is_symlink()) {
        return Err(io("unsafe PA root"));
    }
    Ok(root)
}

/// Resolve isolated workbenches relative to their own local store.
pub(super) fn standalone_home(ctx: &crate::Ctx) -> Result<PathBuf> {
    home_for_database(&crate::cloud_sync::CloudSyncManager::pa_storage_path(ctx))
}

/// Decorated identity config straight from `pa.json`, for the Hub-less bridge.
/// `load_config` migrations stay in memory; no approval gate or CAS is needed
/// for a read-only projection.
pub(super) fn disk_config(dir: &Path) -> Result<Value> {
    if !dir.join("pa.json").is_file() {
        return Err(io("missing pa.json"));
    }
    let mut c = load_config(dir)?.0;
    super::pa_identity::decorate(dir, &mut c);
    super::pa_identity::project_scene(None, &mut c);
    Ok(c)
}

pub(super) fn ensure_pa_home(hub: &Hub) -> Result<PathBuf> {
    let root = home_path(hub)?;
    fs::create_dir_all(&root).map_err(io)?;
    let dir = root.canonicalize().map_err(io)?;
    let reports = dir.join("reflections");
    fs::create_dir_all(&reports).map_err(io)?;
    if reports.canonicalize().map_err(io)? != reports {
        return Err(io("unsafe reflections directory"));
    }
    seed(&dir,"pa.json",&json!({"name":DEFAULT_PA_NAME,"name_default_migrated":true,"avatar":DEFAULT_PA_AVATAR,"avatar_default_migrated":true,"auto_audit_on_delivery":false,"config_version":PA_CONFIG_VERSION,"proxy_enabled":true,"default_autonomy_cap":"alter_ego","reflection_enabled":true,"reflection_cron":"0 23 * * *","auto_drive_level":"l1_safe","allow_auto_fix_tests":true,"allow_auto_small_patch":true,"architecture_smell_fix_threshold":2,"signal_batch_threshold":5,"last_reflection_date":null,"last_reflection_at_ms":null,"version":1,"updated_at_ms":now_ms()}).to_string())?;
    seed(
        &dir,
        "SOP.md",
        "# 场景 → 用户原因 (Why) → 替身判断与验收 SOP\n",
    )?;
    // Keep the existing editor and sync protocol authoritative.
    if !dir.join("AGENT.md").try_exists().map_err(io)? {
        let prior = bot_prompt::read_safe_rule_file(&dir, &dir, "AGENTS.md").map_err(io)?.unwrap_or_default();
        seed(&dir, "AGENT.md", &managed(&prior))?;
    }
    sync_rules(&dir, hub)?;
    Ok(dir)
}
const PA_CONFIG_VERSION: u64 = 9;
fn load_config(dir: &Path) -> Result<(Value, bool)> {
    let mut c: Value = serde_json::from_str(&read(dir, "pa.json")?).map_err(io)?;
    if !c.is_object() {
        return Err(io("invalid pa.json"));
    }
    let migrated_avatar = migrate_default_avatar(&mut c);
    let migrated_name = migrate_default_name(&mut c);
    let migrated = migrated_avatar || migrated_name;
    super::pa_identity::normalize(&mut c)?;
    c.as_object_mut().unwrap().entry("auto_audit_on_delivery").or_insert(json!(false));
    c.as_object_mut().unwrap().entry("audit_github_prs").or_insert(json!(false));
    c.as_object_mut().unwrap().entry("proxy_enabled").or_insert(json!(false));
    c.as_object_mut().unwrap().entry("default_autonomy_cap").or_insert(json!("observe"));
    let old = c["config_version"].as_u64().unwrap_or_default() < PA_CONFIG_VERSION;
    if old {
        if c["proxy_enabled"] == false && c["default_autonomy_cap"] == "observe" {
            c["proxy_enabled"] = json!(true);
            c["default_autonomy_cap"] = json!("alter_ego");
            c["auto_drive_level"] = json!("l1_safe");
        }
        c["config_version"] = json!(PA_CONFIG_VERSION);
    }
    let migrated = migrated || old;
    c["home_dir"] = json!(dir);
    Ok((c, migrated))
}
pub(super) fn migrate_proxy(dir: &Path) -> Result<()> {
    let (c, migrated) = load_config(dir)?;
    if migrated { persist(dir, &c)?; }
    Ok(())
}
pub(super) fn config(dir: &Path) -> Result<Value> {
    Ok(load_config(dir)?.0)
}
pub(super) fn save_config(dir: &Path, c: &mut Value) -> Result<()> {
    c[AVATAR_DEFAULT_MIGRATED] = json!(true);
    c[NAME_DEFAULT_MIGRATED] = json!(true);
    c["version"] = json!(c["version"].as_u64().unwrap_or_default().saturating_add(1));
    c["updated_at_ms"] = json!(now_ms());
    persist(dir, c)
}
pub(super) fn persist(dir: &Path, c: &Value) -> Result<()> {
    let mut disk = c.clone();
    for k in [
        "home_dir", "avatar_image", "background_image", "background_display", "sop_rules_count",
        "taste_slots", "taste_meta", "episodes", "dod_rules", "active_threads",
    ] {
        disk.as_object_mut().unwrap().remove(k);
    }
    write(dir, "pa.json", &disk.to_string())
}
fn cas(old: &Value, input: &Value) -> Result<()> {
    for (k, expected) in [
        ("version", "expected_version"),
        ("sha256", "expected_sha256"),
    ] {
        if input.get(expected).is_some_and(|value| value != &old[k]) {
            return Err(Error(StatusCode::CONFLICT, "PA document changed".into()));
        }
    }
    Ok(())
}
pub(super) fn file_name(n: &str) -> Result<&str> {
    match n {
        "AGENT.md" | "SOP.md" | "MEMORY.md" => Ok(n),
        _ => Err(bad("invalid PA file")),
    }
}
fn document(dir: &Path, name: &str) -> Result<Value> {
    let text = read(dir, file_name(name)?)?;
    let sha = hash(&text);
    let meta = format!(".{name}.json");
    seed(dir, &meta, "{}")?;
    let mut value: Value = serde_json::from_str(&read(dir, &meta)?).map_err(io)?;
    if value["sha256"] != sha {
        value = json!({"name":name,"sha256":sha,"updated_at_ms":now_ms(),"version":value["version"].as_u64().unwrap_or_default().saturating_add(1)});
        write(dir, &meta, &value.to_string())?;
    }
    value["content"] = json!(text);
    Ok(value)
}
pub(super) fn change(
    hub: &Hub,
    dir: &Path,
    name: &str,
    input: &Value,
    revision: bool,
) -> Result<Value> {
    let old = document(dir, name)?;
    cas(&old, input)?;
    let raw = input["content"]
        .as_str()
        .filter(|s| kode_relay_protocol::valid_pa_content(name, s))
        .ok_or_else(|| bad("invalid content"))?;
    let text = if name == "AGENT.md" {
        managed(raw)
    } else {
        raw.into()
    };
    if old["content"] == text {
        return Ok(old);
    }
    write(dir, name, &text)?;
    if revision {
        if let Err(error) = ext::file_revision(hub, name, old["content"].clone(), &text) {
            write(dir, name, old["content"].as_str().unwrap())?;
            return Err(error);
        }
    }
    if matches!(name, "AGENT.md" | "SOP.md") { sync_rules(dir, hub)?; }
    document(dir, name)
}
pub(super) fn prompt(hub: &Hub) -> String {
    let _lock = hub.ext.approval_gate.lock();
    let Ok(dir) = ensure_pa_home(hub) else {
        return RULES.into();
    };
    let mut out = super::ext::pa_proxy::brief(hub,None).unwrap_or_default();
    if let Ok(c) = config(&dir) {
        out.push_str(&format!(
            "\n你的显示名称为 {}。自驱级别 {}，自主补测 {}，小修 {}。observe_only 时仅观察汇报。\n",
            c["name"],
            c["auto_drive_level"].as_str().unwrap_or_default(),
            c["allow_auto_fix_tests"],
            c["allow_auto_small_patch"]
        ));
    }
    for (name, limit) in [("AGENT.md", 160 * 1024), ("SOP.md", 128 * 1024)] {
        if let Ok(text) = read(&dir, name) {
            let text = if name == "AGENT.md" {
                managed(&text)
            } else {
                text
            };
            out.push_str(&format!("\0\n{name}\n"));
            if text.chars().count() > limit {
                let front = if name == "SOP.md" {
                    limit / 4
                } else {
                    limit * 3 / 4
                };
                out.extend(text.chars().take(front));
                out.push_str(&format!("…[{}]…", &hash(&text)[..12]));
                out.extend(
                    text.chars()
                        .rev()
                        .take(limit - front)
                        .collect::<Vec<_>>()
                        .into_iter()
                        .rev(),
                );
            } else {
                out.push_str(&text)
            }
        }
    }
    out
}
pub(super) fn resource(hub: &Hub, path: &str, body: Option<&Value>) -> Result<Value> {
    let _lock = hub.ext.approval_gate.lock();
    resource_locked(hub, path, body)
}
pub(super) fn resource_locked(hub: &Hub, path: &str, body: Option<&Value>) -> Result<Value> {
    let dir = ensure_pa_home(hub)?;
    if path == "config" {
        let (mut c, migrated) = load_config(&dir)?;
        let scopes=json!(super::pa_local::routing_profile(&hub.store).ok_or_else(||io("missing PA profile"))?.private_scopes);
        let migrated=migrated || c["private_scopes"]!=scopes;
        c["private_scopes"]=scopes;
        if let Some(input) = body {
            let was = (c["proxy_enabled"] == true, c["default_autonomy_cap"].clone());
            cas(&c, input)?;
            for (k, v) in input.as_object().ok_or_else(|| bad("expected object"))? {
                match k.as_str() {
                    "default_autonomy_cap" if matches!(v.as_str(),Some("observe"|"L1"|"L2"|"alter_ego")) => {}
                    "proxy_enabled" | "auto_audit_on_delivery" | "audit_github_prs" | "reflection_enabled" | "allow_auto_fix_tests" | "allow_auto_small_patch"
                        if v.is_boolean() => {}
                    "auto_drive_level" if v == "l1_safe" || v == "observe_only" => {}
                    "architecture_smell_fix_threshold" | "signal_batch_threshold"
                        if v.as_u64().is_some_and(|n| n > 0 && n <= 10000) => {}
                    "reflection_cron" if Cron::parse(v.as_str().unwrap_or("")).is_ok() => {}
                    "name" | "avatar" => {}
                    "config_version" | "private_scopes" | "avatar_image" | "background_image" | "background_display"
                    | AVATAR_DEFAULT_MIGRATED
                    | NAME_DEFAULT_MIGRATED
                    | "sop_rules_count"
                    | "home_dir"
                    | "version"
                    | "expected_version"
                    | "updated_at_ms"
                    | "brief_claim_date"
                    | "last_reflection_date"
                    | "last_reflection_at_ms" => continue,
                    _ => return Err(bad(format!("invalid {k}"))),
                }
                c[k] = v.clone();
            }
            super::pa_identity::normalize(&mut c)?;
            if input.get("default_autonomy_cap").is_some() {
                c["auto_drive_level"] = json!(if c["default_autonomy_cap"] == "observe" { "observe_only" } else { "l1_safe" });
            }
            save_config(&dir, &mut c)?;
            if c["proxy_enabled"] == true && (!was.0 || was.1 != c["default_autonomy_cap"]) {
                ext::pa_proxy::schedule_sweep(hub);
            }
            sync_rules(&dir, hub)?;
        } else if migrated {
            persist(&dir, &c)?;
        }
        super::pa_identity::decorate(&dir, &mut c);
        super::pa_identity::project_scene(Some(hub), &mut c);
        return Ok(c);
    }
    if let Some(name) = path.strip_prefix("files/") {
        // Legacy hand-written PA MEMORY.md stays readable so old Git trees and
        // existing notes can be migrated, but there is no second memory editor:
        // preferences now live in shared memory under the PA profile.
        if body.is_some() && name == "MEMORY.md" {
            return Err(Error(
                StatusCode::FORBIDDEN,
                "PA MEMORY.md is read-only; migrate to shared memory".into(),
            ));
        }
        return match body {
            Some(v) => change(hub, &dir, name, v, true),
            None => document(&dir, name),
        };
    }
    super::pa_reflection::get(&dir, path)
}
// A pairing relay has one desktop as the authority. Keep its document mirror
// alongside that desktop's PA data, without involving the relay session DB.
pub(crate) fn mobile_document_sync(ctx: &crate::Ctx, method: &str, body: &Value) -> Result<Value> {
    let dir = standalone_home(ctx)?;
    fs::create_dir_all(&dir).map_err(io)?;
    pairing_document_sync(&dir.canonicalize().map_err(io)?, method, body)
}

fn pairing_document_sync(dir: &Path, method: &str, body: &Value) -> Result<Value> {
    const PATHS: [&str; 6] = ["config", "files/SOP.md", "files/AGENT.md", "files/MEMORY.md", "reflections", "git"];
    const FILE: &str = ".pairing-document-sync.json";
    static GATE: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
    let _guard = GATE.lock();
    let mut mirror: Value = match read(dir, FILE) {
        Ok(text) => serde_json::from_str(&text).map_err(io)?,
        Err(Error(StatusCode::NOT_FOUND, _)) => json!({}),
        Err(error) => return Err(error),
    };
    let mut result = json!({});
    match method {
        "GET" => {
            for path in PATHS {
                if let Some(row) = mirror.get(path) {
                    result[path] = row["version"].clone();
                }
            }
        }
        "POST" => {
            let input = body.as_object().ok_or_else(|| bad("expected document map"))?;
            for path in PATHS {
                let Some(row) = input.get(path) else { continue };
                let version = row["version"].as_i64().filter(|version| *version > 0);
                let valid = match path {
                    "config" => row["reflection_enabled"].is_boolean() && row["reflection_cron"].is_string(),
                    "git" => row["branch"].is_string() && row["auto_sync"].is_boolean(),
                    "reflections" => row["items"].is_array(),
                    _ => row["content"].as_str().is_some_and(|content| {
                        kode_relay_protocol::valid_pa_content(path.trim_start_matches("files/"), content)
                            && row["sha256"] == hash(content)
                    }),
                };
                let Some(mut version) = version.filter(|_| valid && row.to_string().len() <= 512000)
                else {
                    return Err(bad("invalid document"));
                };
                let mut row = row.clone();
                let base = row.as_object_mut().and_then(|row| row.remove("base_version"))
                    .and_then(|base| base.as_i64());
                if let Some(base) = base {
                    version = version.max(base.saturating_add(1));
                    row["version"] = json!(version);
                }
                let current = mirror[path]["version"].as_i64();
                if current.is_none() || (current.is_some_and(|current| version > current)
                    && (base == current || matches!(path, "reflections" | "git")))
                {
                    mirror[path] = row;
                }
                result[path] = mirror[path].clone();
            }
            write(dir, FILE, &mirror.to_string())?;
        }
        _ => return Err(Error(StatusCode::METHOD_NOT_ALLOWED, "invalid document sync method".into())),
    }
    Ok(result)
}

#[test]
fn pa_mobile_document_versions_follow_relay_cas() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().canonicalize().unwrap();
    let sync = |method, input| pairing_document_sync(&dir, method, &input);
    assert_eq!(sync("GET", Value::Null).unwrap(), json!({}));
    let config = |version| json!({
        "config": {"version": version, "reflection_enabled": true, "reflection_cron": "0 23 * * *"}
    });
    assert_eq!(sync("POST", config(5)).unwrap(), config(5));
    assert_eq!(sync("POST", config(7)).unwrap(), config(5));
    let mut update = config(5);
    update["config"]["base_version"] = json!(5);
    assert_eq!(sync("POST", update).unwrap(), config(6));
    assert!(sync("POST", json!({
        "config": {"version":7,"base_version":6,"reflection_enabled":true,"reflection_cron":"0 23 * * *"},
        "files/AGENT.md": {"version":1,"content":"hello","sha256":"wrong"}
    })).is_err());
    assert_eq!(sync("GET", Value::Null).unwrap(), json!({"config": 6}));
    assert_eq!(sync("PUT", config(8)).unwrap_err().0, StatusCode::METHOD_NOT_ALLOWED);
}

pub(crate) async fn request(ctx: Arc<Ctx>, method: &str, path: &str, body: Value) -> Result<Value> {
    let hub = ctx.node_hub.lock().upgrade().ok_or_else(|| {
        Error(
            StatusCode::SERVICE_UNAVAILABLE,
            "PA host unavailable".into(),
        )
    })?;
    if path == "decisions" {
        return ext::pa_proxy::owner(&hub,method,&body);
    }
    if method == "PUT"
        && path.starts_with("files/")
        && body.get("expected_version").is_none()
        && body.get("expected_sha256").is_none()
    {
        return Err(bad("missing file precondition"));
    }
    let value = if matches!(
        (method, path),
        ("GET" | "PUT", "git") | ("POST", "git/sync")
    ) {
        super::pa_git_sync::request(&hub, method, body.clone()).await?
    } else if method == "POST" && path == "reflections/run" {
        super::pa_reflection::run(&ctx, &hub, body.clone(), false).await?
    } else if method == "GET" || method == "PUT" && (path == "config" || path.starts_with("files/"))
    {
        resource(&hub, path, (method == "PUT").then_some(&body))?
    } else {
        return Err(bad("invalid PA request"));
    };
    if method != "GET" && body["dry_run"] != true {
        if path == "config" && body.get("name").is_some() {
            super::pa_identity::refresh_title(&ctx);
        }
        if !path.starts_with("git") {
            super::pa_git_sync::changed(&hub);
        }
        tokio::spawn(async move {
            sync(&ctx, &hub).await;
        });
    }
    Ok(value)
}
pub(crate) async fn api(
    Extension(ctx): Extension<Arc<Ctx>>,
    OriginalUri(uri): OriginalUri,
    method: Method,
    body: Option<Json<Value>>,
) -> Result<Json<Value>> {
    request(
        ctx,
        method.as_str(),
        uri.path().trim_start_matches("/api/v1/pa/"),
        body.map_or(json!({}), |v| v.0),
    )
    .await
    .map(Json)
}

// Exchange snapshots outside the write gate. Reject stale responses and
// concurrent local edits, even if the remote clock is ahead.
pub(crate) async fn sync(ctx: &Ctx, hub: &Arc<Hub>) {
    exchange(ctx, hub, false).await;
}
pub(crate) async fn exchange(ctx: &Ctx, hub: &Arc<Hub>, handshake: bool) {
    use crate::cloud_sync::CloudSyncManager as Cloud;
    let _sync = hub.document_sync.lock().await;
    let Some(account) = Cloud::pa_profile_account(ctx) else {
        return;
    };
    let Ok(dir) = ({
        let _gate = hub.ext.approval_gate.lock();
        ensure_pa_home(hub)
    }) else {
        return;
    };
    let index = format!(".sync-{}.json", hash(&account.join("|")));
    let Ok(mut bases) = ({
        let _lock = hub.ext.approval_gate.lock();
        seed(&dir, &index, "{}")
            .and_then(|_| serde_json::from_str::<Value>(&read(&dir, &index)?).map_err(io))
    }) else {
        return;
    };
    let original = bases.clone();
    let versions = Cloud::pa_request::<Value>(
        ctx,
        reqwest::Method::GET,
        "document-sync",
        None,
        Some(&account),
    )
    .await
    .and_then(|(_, r)| r.ok());
    let reset = versions.as_ref().is_some_and(|v| v["config"].is_null());
    let imported = read(&dir.join(".private"), "imported").ok();
    if versions.is_some()
        && (handshake || reset || bases["restored"] != true || bases["imported"] != json!(imported))
    {
        bases["imported"] = json!(imported);
        ext::flush_pa_proposals(ctx).await;
        if let Ok(payload) = super::pa_local::recovery_snapshot(ctx, hub, &account) {
            bases["restored"] = json!(matches!(
                Cloud::pa_request::<Value>(
                    ctx,
                    reqwest::Method::POST,
                    "rehydrate",
                    Some(payload),
                    Some(&account)
                )
                .await,
                Some((_, Ok(_)))
            ));
        }
    }
    let mut sent = json!({});
    if let Some(versions) = &versions {
        if let Ok(mut git) = super::pa_git_sync::request(hub, "GET", Value::Null).await {
            let digest = hash(&git.to_string());
            if handshake || versions["git"].is_null() || bases["git"] != digest {
                git["version"] = json!(now_ms());
                sent["git"] = git;
            }
        }
    }
    for path in [
        "config",
        "files/AGENT.md",
        "files/SOP.md",
        "reflections",
    ] {
        if !handshake
            && versions.as_ref().is_none_or(|v| v[path].is_number())
            && path == "reflections"
            && bases[path]["stamp"].as_u64() == report_stamp(&dir)
            && bases[path]["stamp"].is_number()
        {
            continue;
        }
        if let Ok(mut value) = resource(hub, path, None) {
            if path == "reflections" {
                value["stamp"] = json!(report_stamp(&dir));
                value["version"] =
                    json!(value["items"][0]["generated_at_ms"].as_u64().unwrap_or(1));
            }
            if path == "config" {
                let obj = value.as_object_mut().unwrap();
                obj.remove("brief_claim_date");
                obj.remove(AVATAR_DEFAULT_MIGRATED);
                obj.remove(NAME_DEFAULT_MIGRATED);
            }
            if path != "reflections" {
                let changed = bases[path]["local"] != fingerprint(&value);
                if !handshake
                    && !changed
                    && versions
                        .as_ref()
                        .is_some_and(|v| v[path].is_number() && v[path] == bases[path]["remote"])
                {
                    continue;
                }
                value["base_version"] = if changed {
                    bases[path]["remote"].clone()
                } else {
                    Value::Null
                };
            }
            sent[path] = value;
        }
    }
    if sent == json!({}) && original == bases {
        ext::flush_pa_proposals(ctx).await;
        return;
    }
    let Some((_, Ok(remote))) = Cloud::pa_request::<Value>(
        ctx,
        reqwest::Method::POST,
        "document-sync",
        Some(sent.clone()),
        Some(&account),
    )
    .await
    else {
        return;
    };
    for (path, local) in sent.as_object().unwrap() {
        let v = &remote[path];
        let Some(version) = v["version"].as_i64() else {
            continue;
        };
        if path == "reflections" {
            if v == local {
                bases[path] = json!({"stamp":local["stamp"]})
            }
            continue;
        }
        if path == "git" {
            let mut value = local.clone();
            value.as_object_mut().unwrap().remove("version");
            bases["git"] = json!(hash(&value.to_string()));
            continue;
        }
        let mut current = fingerprint(local);
        let other = fingerprint(v);
        if other != current {
            if bases[path]["local"] != current && !(bases[path].is_null() && pristine(path, local))
            {
                let snapshot = format!(".conflict-{}-{}.json", hash(path), other);
                if seed(
                    &dir,
                    &snapshot,
                    &json!({"path":path,"remote":v,"local":local}).to_string(),
                )
                .is_err()
                {
                    continue;
                }
                tracing::warn!(%path,%snapshot,"PA sync conflict; retained local document");
                continue;
            }
            if let Err(error) = apply_remote(hub, path, local, v, version) {
                tracing::warn!(?error, "PA remote update deferred");
                continue;
            }
            if path == "config" && local["name"] != v["name"] {
                if let Some(ctx) = hub.ctx.upgrade() {
                    super::pa_identity::refresh_title(&ctx);
                }
            }
            super::pa_git_sync::changed(hub);
            current = other;
        }
        bases[path] = json!({"local":current,"remote":version});
    }
    let _gate = hub.ext.approval_gate.lock();
    if read(&dir, &index).ok().as_deref() == Some(&original.to_string()) {
        let _ = write(&dir, &index, &bases.to_string());
    }
    drop(_gate);
    ext::flush_pa_proposals(ctx).await;
}
pub(super) fn pristine(path: &str, v: &Value) -> bool {
    if v["version"] != 1 {
        return false;
    }
    match path {
        "config" => {
            (v["name"] == DEFAULT_PA_NAME || v["name"] == LEGACY_DEFAULT_PA_NAME)
                && (v["avatar"].is_null() || v["avatar"] == DEFAULT_PA_AVATAR)
                && ((v["proxy_enabled"] == true && v["default_autonomy_cap"] == "alter_ego")
                    || (v["config_version"].is_null() && v["proxy_enabled"].is_null() && v["default_autonomy_cap"].is_null()))
                && v["auto_audit_on_delivery"] != true
                && v["reflection_enabled"] == true
                && v["reflection_cron"] == "0 23 * * *"
                && v["auto_drive_level"] == "l1_safe"
                && v["allow_auto_fix_tests"] == true
                && v["allow_auto_small_patch"] == true
                && v["signal_batch_threshold"] == 5
                && v["architecture_smell_fix_threshold"] == 2
        }
        "files/SOP.md" => v["content"] == "# 场景 → 用户原因 (Why) → 替身判断与验收 SOP\n",
        "files/MEMORY.md" => v["content"] == "# 长期经验与决策偏好索引\n",
        "files/AGENT.md" => v["content"] == managed(""),
        _ => false,
    }
}
fn report_stamp(dir: &Path) -> Option<u64> {
    Some(
        fs::metadata(dir.join("reflections"))
            .ok()?
            .modified()
            .ok()?
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_nanos() as u64,
    )
}
fn fingerprint(v: &Value) -> String {
    if let Some(s) = v["content"].as_str() {
        return hash(s);
    }
    hash(
        &json!([
            v["name"],
            v["avatar"],
            v["avatar_image"],
            v["background_display"],
            v["background_image"],
            v["sop_rules_count"],
            v["proxy_enabled"],v["default_autonomy_cap"],v["audit_github_prs"],
            v["auto_audit_on_delivery"],
            v["reflection_enabled"],
            v["reflection_cron"],
            v["auto_drive_level"],
            v["allow_auto_fix_tests"],
            v["allow_auto_small_patch"],
            v["architecture_smell_fix_threshold"],
            v["signal_batch_threshold"]
        ])
        .to_string(),
    )
}
fn apply_remote(hub: &Hub, path: &str, sent: &Value, incoming: &Value, version: i64) -> Result<()> {
    let mut patch = incoming.clone();
    patch.as_object_mut().unwrap().remove("base_version");
    patch["expected_version"] = sent["version"].clone();
    if path == "config" {
        if !patch["reflection_enabled"].is_boolean() || !patch["reflection_cron"].is_string() {
            return Err(bad("empty remote config"));
        }
    } else {
        let text = patch["content"]
            .as_str()
            .ok_or_else(|| bad("empty remote file"))?;
        if hash(text) != patch["sha256"] {
            return Err(bad("invalid remote hash"));
        }
    }
    let _lock = hub.ext.approval_gate.lock();
    let updated = resource_locked(hub, path, Some(&patch))?;
    let dir = ensure_pa_home(hub)?;
    let (file, mut current) = if path == "config" {
        ("pa.json".into(), config(&dir)?)
    } else {
        let name = file_name(path.strip_prefix("files/").unwrap_or(""))?;
        (format!(".{name}.json"), document(&dir, name)?)
    };
    if path == "config" {
        super::pa_identity::decorate(&dir, &mut current);
        super::pa_identity::project_scene(Some(hub), &mut current);
    }
    if current == updated {
        current["version"] = json!(version.max(current["version"].as_i64().unwrap_or_default()));
        current.as_object_mut().unwrap().remove("content");
        if path == "config" {
            persist(&dir, &current)?
        } else {
            write(&dir, &file, &current.to_string())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn proactive_defaults_migrate_once() {
        let tmp = tempfile::tempdir().unwrap();
        let (_ctx, hub) = open_test_hub(tmp.path(), "pa-proactive");
        let dir = ensure_pa_home(&hub).unwrap();
        let mut c = config(&dir).unwrap();
        assert_eq!((c["proxy_enabled"].clone(), c["default_autonomy_cap"].clone()), (json!(true), json!("alter_ego")));
        c["config_version"]=json!(8);
        c["proxy_enabled"]=json!(false);
        c["default_autonomy_cap"]=json!("observe");
        persist(&dir,&c).unwrap();
        resource(&hub,"config",None).unwrap();
        let disk: Value=serde_json::from_str(&read(&dir,"pa.json").unwrap()).unwrap();
        assert_eq!(disk["config_version"],9);
        assert_eq!(disk["proxy_enabled"],true);
        assert_eq!(disk["default_autonomy_cap"],"alter_ego");
        resource(&hub,"config",Some(&json!({"proxy_enabled":false,"default_autonomy_cap":"observe"}))).unwrap();
        assert_eq!(config(&dir).unwrap()["proxy_enabled"],false);
        assert_eq!(config(&dir).unwrap()["default_autonomy_cap"],"observe");
    }

    use super::*;
    #[test]
    fn inline_avatar_uses_image_store_but_paths_are_rejected() {
        let tmp = tempfile::tempdir().unwrap();
        let mut config = json!({"avatar":"data:image/png;base64,iVBORw0KGgo="});
        super::super::pa_identity::normalize(&mut config).unwrap();
        super::super::pa_identity::decorate(tmp.path(), &mut config);
        assert_eq!(config["avatar_image"]["mime"], "image/png");
        for invalid in ["/private/file.png", "data:image/png;base64,!!!"] {
            assert!(super::super::pa_identity::normalize(&mut json!({"avatar":invalid})).is_err());
        }
    }

    #[test]
    fn malformed_blocks_preserve_handwritten_content() {
        for raw in [
            format!("text {START} note {END}"),
            format!("{START}\nnotes"),
            format!("{START}\n{START}\nnotes\n{END}"),
        ] {
            let fixed = managed(&raw);
            assert!(fixed.ends_with(&raw));
            assert_eq!(managed(&fixed), fixed);
        }
        assert!(!managed(&format!("{START}\nobsolete\n{END}")).contains("obsolete"));
    }

    #[test]
    fn default_config_uses_kode_mascot_and_pristine_accepts_legacy_null() {
        let mut seeded = json!({
            "name": DEFAULT_PA_NAME,
            "name_default_migrated": true,
            "avatar": DEFAULT_PA_AVATAR,
            "avatar_default_migrated": true,
            "reflection_enabled": true,
            "reflection_cron": "0 23 * * *",
            "auto_drive_level": "l1_safe",
            "allow_auto_fix_tests": true,
            "allow_auto_small_patch": true,
            "signal_batch_threshold": 5,
            "architecture_smell_fix_threshold": 2,
            "version": 1,
        });
        assert!(pristine("config", &seeded));
        seeded["name"] = json!(LEGACY_DEFAULT_PA_NAME);
        assert!(pristine("config", &seeded));
        seeded["name"] = json!("Jarvis");
        assert!(!pristine("config", &seeded));
        seeded["name"] = json!(DEFAULT_PA_NAME);
        seeded["avatar"] = Value::Null;
        assert!(pristine("config", &seeded));
        seeded["avatar"] = json!("gallery/custom");
        assert!(!pristine("config", &seeded));
    }

    fn open_test_hub(base: &Path, node_id: &str) -> (Arc<Ctx>, Arc<Hub>) {
        let ctx = crate::build_test_ctx(crate::Config::default(), "fixture".into());
        let hub = Hub::open(
            super::super::Config {
                node_id: node_id.into(),
                database: base.join("test.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        (ctx, hub)
    }

    #[tokio::test]
    async fn rules_preserve_surrounding_text_and_full_sop() {
        let tmp = tempfile::tempdir().unwrap();
        let (_ctx, hub) = open_test_hub(tmp.path(), "pa-rules");
        let dir = ensure_pa_home(&hub).unwrap();
        let initial = read(&dir, "AGENTS.md").unwrap();
        write(&dir, "AGENTS.md", &format!("before\n{initial}\nafter")).unwrap();
        let sop = "中文".repeat(1500);
        write(&dir, "SOP.md", &sop).unwrap();
        sync_rules(&dir, &hub).unwrap();
        let rules = read(&dir, "AGENTS.md").unwrap();
        assert!(rules.starts_with("before\n") && rules.ends_with("\nafter"));
        assert!(rules.contains(&sop) && rules.contains("audit_github_prs"));
        sync_rules(&dir, &hub).unwrap();
        assert_eq!(rules, read(&dir, "AGENTS.md").unwrap());
    }

    #[tokio::test]
    async fn fresh_seed_includes_default_avatar_and_migration_marker() {
        let tmp = tempfile::tempdir().unwrap();
        let (ctx, hub) = open_test_hub(tmp.path(), "pa-seed-test");
        let dir = ensure_pa_home(&hub).unwrap();
        let disk: Value =
            serde_json::from_str(&fs::read_to_string(dir.join("pa.json")).unwrap()).unwrap();
        assert_eq!(disk["name"], DEFAULT_PA_NAME);
        assert_eq!(disk[NAME_DEFAULT_MIGRATED], true);
        assert_eq!(disk["avatar"], DEFAULT_PA_AVATAR);
        assert_eq!(disk[AVATAR_DEFAULT_MIGRATED], true);
        assert_eq!(disk["version"], 1);
        assert!(disk.get("home_dir").is_none());

        let loaded = resource(&hub, "config", None).unwrap();
        assert_eq!(loaded["name"], DEFAULT_PA_NAME);
        assert_eq!(loaded[NAME_DEFAULT_MIGRATED], true);
        assert_eq!(loaded["avatar"], DEFAULT_PA_AVATAR);
        assert_eq!(loaded[AVATAR_DEFAULT_MIGRATED], true);
        assert!(pristine("config", &loaded));
        assert_eq!(loaded["background_display"], "still");
        assert_eq!(loaded["background_image"]["mime"], "image/webp");
        assert!(disk.get("background_image").is_none());
        let index = hub.store.document("session-index").unwrap();
        hub.store.save_documents([("session-index", index["revision"].as_u64().unwrap(),
            json!({"presentation":{"interface":{"avatarBackground":"off"}}}))]).unwrap();

        let state = super::super::pa_local::state(axum::Extension(ctx))
            .await
            .unwrap()
            .0;
        assert_eq!(state["name"], DEFAULT_PA_NAME);
        assert_eq!(state["pa_state"]["name"], DEFAULT_PA_NAME);
        assert_eq!(state["avatar"], DEFAULT_PA_AVATAR);
        assert_eq!(state["pa_state"]["avatar"], DEFAULT_PA_AVATAR);
        assert_eq!(state["pa_state"]["background_display"], "off");
        assert!(state["background_image"].is_null());
    }

    #[tokio::test]
    async fn legacy_null_avatar_migrates_once_under_lock_without_unlocked_read_writes() {
        let tmp = tempfile::tempdir().unwrap();
        let pa_dir = tmp.path().join("pa");
        fs::create_dir_all(&pa_dir).unwrap();
        let legacy_raw = json!({
            "name": "PA",
            "avatar": null,
            "reflection_enabled": true,
            "reflection_cron": "0 23 * * *",
            "auto_drive_level": "l1_safe",
            "allow_auto_fix_tests": true,
            "allow_auto_small_patch": true,
            "architecture_smell_fix_threshold": 2,
            "signal_batch_threshold": 5,
            "last_reflection_date": "2026-12-28",
            "last_reflection_at_ms": 1798470000000u64,
            "version": 2,
            "updated_at_ms": 1798470000000u64
        })
        .to_string();
        fs::write(pa_dir.join("pa.json"), &legacy_raw).unwrap();

        let (ctx, hub) = open_test_hub(tmp.path(), "pa-legacy-null");
        // Unlocked paths (`ensure_pa_home` and `config`) must not write to `pa.json` on disk.
        let dir = ensure_pa_home(&hub).unwrap();
        assert_eq!(fs::read_to_string(dir.join("pa.json")).unwrap(), legacy_raw);
        let in_memory = config(&dir).unwrap();
        assert_eq!(in_memory["name"], DEFAULT_PA_NAME);
        assert_eq!(in_memory[NAME_DEFAULT_MIGRATED], true);
        assert_eq!(in_memory["avatar"], DEFAULT_PA_AVATAR);
        assert_eq!(in_memory[AVATAR_DEFAULT_MIGRATED], true);
        assert_eq!(fs::read_to_string(dir.join("pa.json")).unwrap(), legacy_raw);

        // Lock-holding `resource(..., "config", None)` (used by GET /config and GET /state) persists once.
        let loaded = resource(&hub, "config", None).unwrap();
        assert_eq!(loaded["name"], DEFAULT_PA_NAME);
        assert_eq!(loaded[NAME_DEFAULT_MIGRATED], true);
        assert_eq!(loaded["avatar"], DEFAULT_PA_AVATAR);
        assert_eq!(loaded[AVATAR_DEFAULT_MIGRATED], true);
        assert_eq!(loaded["avatar_image"]["mime"], "image/webp");

        let disk: Value =
            serde_json::from_str(&fs::read_to_string(dir.join("pa.json")).unwrap()).unwrap();
        assert_eq!(disk["name"], DEFAULT_PA_NAME);
        assert_eq!(disk[NAME_DEFAULT_MIGRATED], true);
        assert_eq!(disk["avatar"], DEFAULT_PA_AVATAR);
        assert_eq!(disk[AVATAR_DEFAULT_MIGRATED], true);
        assert_eq!(disk["version"], 2);
        assert_eq!(disk["last_reflection_date"], "2026-12-28");
        assert!(disk.get("home_dir").is_none());

        let state = super::super::pa_local::state(axum::Extension(ctx))
            .await
            .unwrap()
            .0;
        assert_eq!(state["name"], DEFAULT_PA_NAME);
        assert_eq!(state["pa_state"]["name"], DEFAULT_PA_NAME);
        assert_eq!(state["avatar"], DEFAULT_PA_AVATAR);
        assert_eq!(state["pa_state"]["avatar"], DEFAULT_PA_AVATAR);

        // Marker explicitly set to false or missing avatar field also migrates cleanly.
        let mut false_marker =
            json!({"name": "PA", "avatar": null, "avatar_default_migrated": false});
        assert!(migrate_default_avatar(&mut false_marker));
        assert_eq!(false_marker["avatar"], DEFAULT_PA_AVATAR);
        assert_eq!(false_marker[AVATAR_DEFAULT_MIGRATED], true);

        let mut missing_avatar = json!({"name": "PA"});
        assert!(migrate_default_avatar(&mut missing_avatar));
        assert_eq!(missing_avatar["avatar"], DEFAULT_PA_AVATAR);
        assert_eq!(missing_avatar[AVATAR_DEFAULT_MIGRATED], true);
    }

    #[tokio::test]
    async fn empty_and_whitespace_legacy_avatars_migrate_to_default() {
        for raw_avatar in ["", "   \t\n  "] {
            let tmp = tempfile::tempdir().unwrap();
            let pa_dir = tmp.path().join("pa");
            fs::create_dir_all(&pa_dir).unwrap();
            fs::write(
                pa_dir.join("pa.json"),
                json!({
                    "name": "PA",
                    "avatar": raw_avatar,
                    "reflection_enabled": true,
                    "reflection_cron": "0 23 * * *",
                    "auto_drive_level": "l1_safe",
                    "allow_auto_fix_tests": true,
                    "allow_auto_small_patch": true,
                    "architecture_smell_fix_threshold": 2,
                    "signal_batch_threshold": 5,
                    "last_reflection_date": null,
                    "last_reflection_at_ms": null,
                    "version": 1,
                    "updated_at_ms": 1798470000000u64
                })
                .to_string(),
            )
            .unwrap();
            let (_ctx, hub) = open_test_hub(tmp.path(), "pa-legacy-blank");
            let loaded = resource(&hub, "config", None).unwrap();
            assert_eq!(loaded["avatar"], DEFAULT_PA_AVATAR);
            assert_eq!(loaded[AVATAR_DEFAULT_MIGRATED], true);
            let dir = ensure_pa_home(&hub).unwrap();
            let disk: Value =
                serde_json::from_str(&fs::read_to_string(dir.join("pa.json")).unwrap()).unwrap();
            assert_eq!(disk["avatar"], DEFAULT_PA_AVATAR);
            assert_eq!(disk[AVATAR_DEFAULT_MIGRATED], true);
        }
    }

    #[tokio::test]
    async fn apply_remote_replays_config_and_unknown_fields_still_return_400() {
        let tmp = tempfile::tempdir().unwrap();
        let (_ctx, hub) = open_test_hub(tmp.path(), "pa-apply-remote");
        let sent = resource(&hub, "config", None).unwrap();
        assert_eq!(sent["version"], 1);

        // Unknown fields on PUT /config and apply_remote must still be rejected with 400.
        let err = resource(&hub, "config", Some(&json!({"unexpected_key": true}))).unwrap_err();
        assert_eq!(err.0, StatusCode::BAD_REQUEST);
        assert!(err.1.contains("invalid unexpected_key"), "{}", err.1);

        let mut bad_remote = sent.clone();
        bad_remote["unexpected_remote_key"] = json!(1);
        let remote_err = apply_remote(&hub, "config", &sent, &bad_remote, 5).unwrap_err();
        assert_eq!(remote_err.0, StatusCode::BAD_REQUEST);
        assert!(
            remote_err.1.contains("invalid unexpected_remote_key"),
            "{}",
            remote_err.1
        );

        // Sanitized remote payload (without `avatar_default_migrated`) updates avatar to null and preserves local marker.
        let incoming = json!({
            "name": "远端PA",
            "avatar": null,
            "reflection_enabled": true,
            "reflection_cron": "0 23 * * *",
            "auto_drive_level": "observe_only",
            "allow_auto_fix_tests": true,
            "allow_auto_small_patch": false,
            "architecture_smell_fix_threshold": 3,
            "signal_batch_threshold": 5,
            "base_version": 1,
            "version": 9
        });
        apply_remote(&hub, "config", &sent, &incoming, 9).unwrap();

        let dir = ensure_pa_home(&hub).unwrap();
        let disk: Value =
            serde_json::from_str(&fs::read_to_string(dir.join("pa.json")).unwrap()).unwrap();
        assert_eq!(disk["name"], "远端PA");
        assert!(disk["avatar"].is_null());
        assert_eq!(disk[AVATAR_DEFAULT_MIGRATED], true);
        assert_eq!(disk[NAME_DEFAULT_MIGRATED], true);
        assert_eq!(disk["version"], 9);

        // A remote payload carrying `avatar_default_migrated` / `name_default_migrated` also replays cleanly without resetting the markers.
        let sent_v9 = resource(&hub, "config", None).unwrap();
        let mut incoming_with_marker = incoming.clone();
        incoming_with_marker["name"] = json!("远端PA-2");
        incoming_with_marker[AVATAR_DEFAULT_MIGRATED] = json!(false);
        incoming_with_marker[NAME_DEFAULT_MIGRATED] = json!(false);
        incoming_with_marker["version"] = json!(12);
        apply_remote(&hub, "config", &sent_v9, &incoming_with_marker, 12).unwrap();

        let reloaded = resource(&hub, "config", None).unwrap();
        assert_eq!(reloaded["name"], "远端PA-2");
        assert!(reloaded["avatar"].is_null());
        assert_eq!(reloaded[AVATAR_DEFAULT_MIGRATED], true);
        assert_eq!(reloaded[NAME_DEFAULT_MIGRATED], true);
        assert_eq!(reloaded["version"], 12);
    }

    #[tokio::test]
    async fn outbound_document_sync_strips_avatar_default_migrated() {
        use axum::routing::{get, post};
        let captured: Arc<parking_lot::Mutex<Option<Value>>> = Arc::new(Default::default());
        let captured_post = captured.clone();
        let app = axum::Router::new()
            .route(
                "/api/v1/pa/document-sync",
                get(|| async { Json(json!({})) }).post(move |Json(body): Json<Value>| {
                    let captured_post = captured_post.clone();
                    async move {
                        *captured_post.lock() = Some(body.clone());
                        Json(body)
                    }
                }),
            )
            .route(
                "/api/v1/pa/rehydrate",
                post(|| async { Json(json!({"ok": true})) }),
            );
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let tmp = tempfile::tempdir().unwrap();
        let (ctx, hub) = open_test_hub(tmp.path(), "pa-outbound-sync");
        let dir = ensure_pa_home(&hub).unwrap();
        let mut c = config(&dir).unwrap();
        c["brief_claim_date"] = json!("2026-12-29");
        persist(&dir, &c).unwrap();

        let cloud_cfg = tmp.path().join("cloud.json");
        fs::write(
            &cloud_cfg,
            json!({
                "installation_id": "pa-outbound-sync",
                "active_backend_id": "relay",
                "backends": [{
                    "id": "relay",
                    "name": "test",
                    "server_url": format!("http://127.0.0.1:{port}"),
                    "kind": "account_relay",
                    "account": {
                        "issuer": "https://id.example.com",
                        "user_id": "user",
                        "access_token": "pa-token",
                        "refresh_token": "r",
                        "expires_at": now_ms() + 3_600_000
                    }
                }]
            })
            .to_string(),
        )
        .unwrap();
        let _manager =
            crate::cloud_sync::CloudSyncManager::isolated_for_test(ctx.clone(), cloud_cfg);

        exchange(&ctx, &hub, true).await;
        server.abort();

        let payload = captured
            .lock()
            .clone()
            .expect("expected POST /api/v1/pa/document-sync payload");
        assert_eq!(payload["config"]["name"], DEFAULT_PA_NAME);
        assert_eq!(payload["config"]["avatar"], DEFAULT_PA_AVATAR);
        assert!(
            payload["config"].get(AVATAR_DEFAULT_MIGRATED).is_none(),
            "outbound config must strip {AVATAR_DEFAULT_MIGRATED}: {}",
            payload["config"]
        );
        assert!(
            payload["config"].get(NAME_DEFAULT_MIGRATED).is_none(),
            "outbound config must strip {NAME_DEFAULT_MIGRATED}: {}",
            payload["config"]
        );
        assert!(payload["config"].get("brief_claim_date").is_none());
    }

    #[tokio::test]
    async fn hubless_bridge_projects_disk_name_avatars_and_wallpaper() {
        let tmp = tempfile::tempdir().unwrap();
        let (_ctx, hub) = open_test_hub(tmp.path(), "pa-disk-identity");
        let dir = ensure_pa_home(&hub).unwrap();

        // A gallery portrait: name, still and wallpaper must all come from
        // pa.json / the bundled gallery even without a messaging Hub.
        let mut c = config(&dir).unwrap();
        c["name"] = json!("智姬");
        c["avatar"] = json!("gallery/Kode娘");
        persist(&dir, &c).unwrap();
        let mut out = json!({"pa_state": {}});
        super::super::pa_identity::project(None, Some(&dir), &mut out);
        assert_eq!(out["name"], "智姬");
        assert_eq!(out["pa_state"]["name"], "智姬");
        assert_eq!(out["avatar"], "gallery/Kode娘");
        assert_eq!(out["pa_state"]["avatar"], "gallery/Kode娘");
        assert_eq!(out["avatar_image"]["mime"], "image/webp");
        assert_eq!(out["background_display"], "still");
        assert_eq!(out["background_image"]["mime"], "image/webp");
        assert_eq!(out["pa_state"]["background_image"]["id"], out["background_image"]["id"]);
        assert!(disk_config(&dir).unwrap().get("background_image").is_some());
        assert!(read(&dir, "pa.json").unwrap().contains("智姬"));

        // A custom uploaded portrait keeps its name and still resolves through
        // the authenticated image store; it has no gallery wallpaper.
        c["avatar"] = json!("data:image/png;base64,YQ==");
        persist(&dir, &c).unwrap();
        let mut custom = json!({"pa_state": {}});
        super::super::pa_identity::project(None, Some(&dir), &mut custom);
        assert_eq!(custom["name"], "智姬");
        assert_eq!(custom["avatar"], "data:image/png;base64,YQ==");
        assert_eq!(custom["avatar_image"]["id"].as_str().unwrap().len(), 32);
        assert_eq!(custom["background_display"], "still");
        assert!(custom["background_image"].is_null());

        // The hard-coded default is only a last resort when there is no home.
        let mut orphan = json!({"pa_state": {}});
        super::super::pa_identity::project(None, None, &mut orphan);
        assert_eq!(orphan["name"], DEFAULT_PA_NAME);
        assert_eq!(orphan["avatar"], DEFAULT_PA_AVATAR);
    }

    #[tokio::test]
    async fn legacy_custom_avatar_is_preserved_during_migration() {
        let tmp = tempfile::tempdir().unwrap();
        let pa_dir = tmp.path().join("pa");
        fs::create_dir_all(&pa_dir).unwrap();
        fs::write(
            pa_dir.join("pa.json"),
            json!({
                "name": "阿诺",
                "avatar": "gallery/custom-fox",
                "reflection_enabled": true,
                "reflection_cron": "0 23 * * *",
                "auto_drive_level": "l1_safe",
                "allow_auto_fix_tests": true,
                "allow_auto_small_patch": true,
                "architecture_smell_fix_threshold": 2,
                "signal_batch_threshold": 5,
                "last_reflection_date": null,
                "last_reflection_at_ms": null,
                "version": 3,
                "updated_at_ms": 1798470000000u64
            })
            .to_string(),
        )
        .unwrap();

        let (_ctx, hub) = open_test_hub(tmp.path(), "pa-legacy-custom");
        let loaded = resource(&hub, "config", None).unwrap();
        assert_eq!(loaded["name"], "阿诺");
        assert_eq!(loaded["avatar"], "gallery/custom-fox");
        assert_eq!(loaded[AVATAR_DEFAULT_MIGRATED], true);

        let dir = ensure_pa_home(&hub).unwrap();
        let disk: Value =
            serde_json::from_str(&fs::read_to_string(dir.join("pa.json")).unwrap()).unwrap();
        assert_eq!(disk["avatar"], "gallery/custom-fox");
        assert_eq!(disk[AVATAR_DEFAULT_MIGRATED], true);
        assert_eq!(disk["version"], 3);
    }

    #[tokio::test]
    async fn explicit_null_avatar_after_migration_stays_null_across_reload() {
        let tmp = tempfile::tempdir().unwrap();
        let (_ctx, hub) = open_test_hub(tmp.path(), "pa-explicit-null");
        let initial = resource(&hub, "config", None).unwrap();
        assert_eq!(initial["avatar"], DEFAULT_PA_AVATAR);

        let cleared = resource(
            &hub,
            "config",
            Some(&json!({
                "name": "PA",
                "avatar": null,
                "expected_version": initial["version"]
            })),
        )
        .unwrap();
        assert!(cleared["avatar"].is_null());
        assert!(cleared["avatar_image"].is_null());
        assert_eq!(cleared[AVATAR_DEFAULT_MIGRATED], true);

        let dir = ensure_pa_home(&hub).unwrap();
        let disk: Value =
            serde_json::from_str(&fs::read_to_string(dir.join("pa.json")).unwrap()).unwrap();
        assert!(disk["avatar"].is_null());
        assert_eq!(disk[AVATAR_DEFAULT_MIGRATED], true);

        // Echoing back a full config payload (e.g. from remote sync) must not reject or clear the marker.
        let mut echoed = cleared.clone();
        echoed[AVATAR_DEFAULT_MIGRATED] = json!(false);
        echoed["expected_version"] = cleared["version"].clone();
        let after_echo = resource(&hub, "config", Some(&echoed)).unwrap();
        assert!(after_echo["avatar"].is_null());
        assert_eq!(after_echo[AVATAR_DEFAULT_MIGRATED], true);

        // Simulate restart by opening a fresh Hub on a new dir seeded with the persisted pa.json.
        let restart_tmp = tempfile::tempdir().unwrap();
        let restart_pa = restart_tmp.path().join("pa");
        fs::create_dir_all(&restart_pa).unwrap();
        fs::copy(dir.join("pa.json"), restart_pa.join("pa.json")).unwrap();
        let (restart_ctx, restart_hub) = open_test_hub(restart_tmp.path(), "pa-restarted");
        let reloaded = resource(&restart_hub, "config", None).unwrap();
        assert!(reloaded["avatar"].is_null());
        assert!(reloaded["avatar_image"].is_null());
        assert_eq!(reloaded[AVATAR_DEFAULT_MIGRATED], true);

        let state = super::super::pa_local::state(axum::Extension(restart_ctx))
            .await
            .unwrap()
            .0;
        assert!(state["avatar"].is_null());
        assert!(state["pa_state"]["avatar"].is_null());
    }

    #[tokio::test]
    async fn legacy_unmigrated_pa_name_migrates_once_to_kira() {
        // Existing installation that already ran avatar migration (`avatar_default_migrated: true`)
        // but still carries the unmigrated default `"PA"` name (including whitespace / blank / null / missing).
        for raw in [
            json!({"name": "PA", "avatar": DEFAULT_PA_AVATAR, "avatar_default_migrated": true}),
            json!({"name": "  PA \t ", "avatar": DEFAULT_PA_AVATAR, "avatar_default_migrated": true, "name_default_migrated": false}),
            json!({"name": "   ", "avatar": DEFAULT_PA_AVATAR, "avatar_default_migrated": true}),
            json!({"name": null, "avatar": DEFAULT_PA_AVATAR, "avatar_default_migrated": true}),
            json!({"avatar": DEFAULT_PA_AVATAR, "avatar_default_migrated": true}),
        ] {
            let tmp = tempfile::tempdir().unwrap();
            let pa_dir = tmp.path().join("pa");
            fs::create_dir_all(&pa_dir).unwrap();
            let mut doc = json!({
                "reflection_enabled": true,
                "reflection_cron": "0 23 * * *",
                "auto_drive_level": "l1_safe",
                "allow_auto_fix_tests": true,
                "allow_auto_small_patch": true,
                "architecture_smell_fix_threshold": 2,
                "signal_batch_threshold": 5,
                "last_reflection_date": null,
                "last_reflection_at_ms": null,
                "version": 4,
                "updated_at_ms": 1798470000000u64
            });
            for (k, v) in raw.as_object().unwrap() {
                doc[k] = v.clone();
            }
            let legacy_raw = doc.to_string();
            fs::write(pa_dir.join("pa.json"), &legacy_raw).unwrap();

            let (ctx, hub) = open_test_hub(tmp.path(), "pa-name-migrate");
            let dir = ensure_pa_home(&hub).unwrap();
            assert_eq!(fs::read_to_string(dir.join("pa.json")).unwrap(), legacy_raw);

            let loaded = resource(&hub, "config", None).unwrap();
            assert_eq!(loaded["name"], DEFAULT_PA_NAME);
            assert_eq!(loaded[NAME_DEFAULT_MIGRATED], true);
            assert_eq!(loaded["version"], 4);

            let disk: Value =
                serde_json::from_str(&fs::read_to_string(dir.join("pa.json")).unwrap()).unwrap();
            assert_eq!(disk["name"], DEFAULT_PA_NAME);
            assert_eq!(disk[NAME_DEFAULT_MIGRATED], true);
            assert_eq!(disk["version"], 4);

            let state = super::super::pa_local::state(axum::Extension(ctx))
                .await
                .unwrap()
                .0;
            assert_eq!(state["name"], DEFAULT_PA_NAME);
            assert_eq!(state["pa_state"]["name"], DEFAULT_PA_NAME);
        }
    }

    #[tokio::test]
    async fn migrated_pa_name_and_custom_names_are_never_overwritten() {
        // 1. Legacy custom names without `name_default_migrated` (or with `false`) must never be overwritten.
        for (custom_name, marker) in [("小秘", None), ("Jarvis", Some(false))] {
            let tmp = tempfile::tempdir().unwrap();
            let pa_dir = tmp.path().join("pa");
            fs::create_dir_all(&pa_dir).unwrap();
            let mut doc = json!({
                "name": custom_name,
                "avatar": DEFAULT_PA_AVATAR,
                "avatar_default_migrated": true,
                "reflection_enabled": true,
                "reflection_cron": "0 23 * * *",
                "auto_drive_level": "l1_safe",
                "allow_auto_fix_tests": true,
                "allow_auto_small_patch": true,
                "architecture_smell_fix_threshold": 2,
                "signal_batch_threshold": 5,
                "last_reflection_date": null,
                "last_reflection_at_ms": null,
                "version": 5,
                "updated_at_ms": 1798470000000u64
            });
            if let Some(flag) = marker {
                doc[NAME_DEFAULT_MIGRATED] = json!(flag);
            }
            fs::write(pa_dir.join("pa.json"), doc.to_string()).unwrap();

            let (ctx, hub) = open_test_hub(tmp.path(), "pa-custom-name");
            let loaded = resource(&hub, "config", None).unwrap();
            assert_eq!(loaded["name"], custom_name);
            assert_eq!(loaded[NAME_DEFAULT_MIGRATED], true);

            let dir = ensure_pa_home(&hub).unwrap();
            let disk: Value =
                serde_json::from_str(&fs::read_to_string(dir.join("pa.json")).unwrap()).unwrap();
            assert_eq!(disk["name"], custom_name);
            assert_eq!(disk[NAME_DEFAULT_MIGRATED], true);
            assert_eq!(disk["version"], 5);

            let state = super::super::pa_local::state(axum::Extension(ctx))
                .await
                .unwrap()
                .0;
            assert_eq!(state["name"], custom_name);
            assert_eq!(state["pa_state"]["name"], custom_name);
        }

        // 2. An already-migrated `"PA"` on disk (`name_default_migrated: true`) stays `"PA"`.
        let migrated_tmp = tempfile::tempdir().unwrap();
        let migrated_pa_dir = migrated_tmp.path().join("pa");
        fs::create_dir_all(&migrated_pa_dir).unwrap();
        fs::write(
            migrated_pa_dir.join("pa.json"),
            json!({
                "name": "PA",
                "name_default_migrated": true,
                "avatar": DEFAULT_PA_AVATAR,
                "avatar_default_migrated": true,
                "reflection_enabled": true,
                "reflection_cron": "0 23 * * *",
                "auto_drive_level": "l1_safe",
                "allow_auto_fix_tests": true,
                "allow_auto_small_patch": true,
                "architecture_smell_fix_threshold": 2,
                "signal_batch_threshold": 5,
                "last_reflection_date": null,
                "last_reflection_at_ms": null,
                "version": 6,
                "updated_at_ms": 1798470000000u64
            })
            .to_string(),
        )
        .unwrap();
        let (migrated_ctx, migrated_hub) = open_test_hub(migrated_tmp.path(), "pa-already-migrated");
        let kept = resource(&migrated_hub, "config", None).unwrap();
        assert_eq!(kept["name"], "PA");
        assert_eq!(kept[NAME_DEFAULT_MIGRATED], true);
        let migrated_state = super::super::pa_local::state(axum::Extension(migrated_ctx))
            .await
            .unwrap()
            .0;
        assert_eq!(migrated_state["name"], "PA");
        assert_eq!(migrated_state["pa_state"]["name"], "PA");

        // 3. Explicit user rename back to `"PA"` stays `"PA"` across reload/restart,
        //    and empty/whitespace save resets back to `"Kira"`.
        let explicit_tmp = tempfile::tempdir().unwrap();
        let (_ctx, explicit_hub) = open_test_hub(explicit_tmp.path(), "pa-explicit-rename");
        let initial = resource(&explicit_hub, "config", None).unwrap();
        assert_eq!(initial["name"], DEFAULT_PA_NAME);

        let renamed_pa = resource(
            &explicit_hub,
            "config",
            Some(&json!({
                "name": " PA ",
                "expected_version": initial["version"]
            })),
        )
        .unwrap();
        assert_eq!(renamed_pa["name"], "PA");
        assert_eq!(renamed_pa[NAME_DEFAULT_MIGRATED], true);

        let mut echoed = renamed_pa.clone();
        echoed[NAME_DEFAULT_MIGRATED] = json!(false);
        echoed["expected_version"] = renamed_pa["version"].clone();
        let after_echo = resource(&explicit_hub, "config", Some(&echoed)).unwrap();
        assert_eq!(after_echo["name"], "PA");
        assert_eq!(after_echo[NAME_DEFAULT_MIGRATED], true);

        let dir = ensure_pa_home(&explicit_hub).unwrap();
        let restart_tmp = tempfile::tempdir().unwrap();
        let restart_pa = restart_tmp.path().join("pa");
        fs::create_dir_all(&restart_pa).unwrap();
        fs::copy(dir.join("pa.json"), restart_pa.join("pa.json")).unwrap();
        let (_restart_ctx, restart_hub) = open_test_hub(restart_tmp.path(), "pa-explicit-restarted");
        let reloaded = resource(&restart_hub, "config", None).unwrap();
        assert_eq!(reloaded["name"], "PA");
        assert_eq!(reloaded[NAME_DEFAULT_MIGRATED], true);

        let reset = resource(
            &restart_hub,
            "config",
            Some(&json!({
                "name": "   \t ",
                "expected_version": reloaded["version"]
            })),
        )
        .unwrap();
        assert_eq!(reset["name"], DEFAULT_PA_NAME);
        assert_eq!(reset[NAME_DEFAULT_MIGRATED], true);

        // Hubless `pa_identity` fallbacks also return `"Kira"`.
        let orphan_ctx = crate::build_test_ctx(crate::Config::default(), "orphan".into());
        assert_eq!(super::super::pa_identity::name(&orphan_ctx), DEFAULT_PA_NAME);
        let mut projected = json!({"pa_state": {}});
        super::super::pa_identity::project(None, None, &mut projected);
        assert_eq!(projected["name"], DEFAULT_PA_NAME);
        assert_eq!(projected["pa_state"]["name"], DEFAULT_PA_NAME);
    }
}
