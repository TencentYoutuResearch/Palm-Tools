//! Local PA documents. All read/modify/write operations use the approval gate,
//! shared with revision rollback. Never derive a filename from an unchecked URI.
use super::{
    bot_prompt,
    ext::{self, schedule::Cron, Error},
    Hub,
};
use crate::{now_ms, Ctx};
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

pub(super) fn sync_rules(dir: &Path) -> Result<()> {
    let legacy = managed(&read(dir, "AGENT.md")?);
    let current = bot_prompt::read_safe_rule_file(dir, dir, "AGENTS.md").map_err(io)?;
    // Preserve any native instructions that predate the managed mirror.
    const BEGIN: &str = "<!-- kode:pa-rules:start -->";
    const END_RULES: &str = "<!-- kode:pa-rules:end -->";
    let original = current.as_deref().unwrap_or_default();
    let custom = original.strip_prefix(BEGIN)
        .and_then(|body| body.rsplit_once(END_RULES))
        .map_or(original, |(_, suffix)| suffix);
    let next = format!("{BEGIN}\n{legacy}\n{END_RULES}{custom}");
    bot_prompt::write_if_changed_atomic(dir, "AGENTS.md", &next, current.as_deref()).map_err(io)?;
    let claude = bot_prompt::read_safe_rule_file(dir, dir, "CLAUDE.md").map_err(io)?.unwrap_or_default();
    if !claude.lines().any(|line| line.trim() == "@AGENTS.md") {
        write(dir, "CLAUDE.md", &format!("@AGENTS.md\n{claude}"))?;
    }
    Ok(())
}

pub(super) fn home_path(hub: &Hub) -> Result<PathBuf> {
    let base = hub
        .config
        .database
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
pub(super) fn ensure_pa_home(hub: &Hub) -> Result<PathBuf> {
    let root = home_path(hub)?;
    fs::create_dir_all(&root).map_err(io)?;
    let dir = root.canonicalize().map_err(io)?;
    let reports = dir.join("reflections");
    fs::create_dir_all(&reports).map_err(io)?;
    if reports.canonicalize().map_err(io)? != reports {
        return Err(io("unsafe reflections directory"));
    }
    seed(&dir,"pa.json",&json!({"name":"PA","avatar":null,"auto_audit_on_delivery":false,"reflection_enabled":true,"reflection_cron":"0 23 * * *","auto_drive_level":"l1_safe","allow_auto_fix_tests":true,"allow_auto_small_patch":true,"architecture_smell_fix_threshold":2,"signal_batch_threshold":5,"last_reflection_date":null,"last_reflection_at_ms":null,"version":1,"updated_at_ms":now_ms()}).to_string())?;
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
    sync_rules(&dir)?;
    Ok(dir)
}
pub(super) fn config(dir: &Path) -> Result<Value> {
    let mut c: Value = serde_json::from_str(&read(dir, "pa.json")?).map_err(io)?;
    if !c.is_object() {
        return Err(io("invalid pa.json"));
    }
    super::pa_identity::normalize(&mut c)?;
    c.as_object_mut().unwrap().entry("auto_audit_on_delivery").or_insert(json!(false));
    c["home_dir"] = json!(dir);
    Ok(c)
}
pub(super) fn save_config(dir: &Path, c: &mut Value) -> Result<()> {
    c["version"] = json!(c["version"].as_u64().unwrap_or_default().saturating_add(1));
    c["updated_at_ms"] = json!(now_ms());
    persist(dir, c)
}
pub(super) fn persist(dir: &Path, c: &Value) -> Result<()> {
    let mut disk = c.clone();
    for k in ["home_dir", "avatar_image", "sop_rules_count"] {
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
    if name == "AGENT.md" { sync_rules(dir)?; }
    document(dir, name)
}
pub(super) fn prompt(hub: &Hub) -> String {
    let _lock = hub.ext.approval_gate.lock();
    let Ok(dir) = ensure_pa_home(hub) else {
        return RULES.into();
    };
    let mut out = String::new();
    if let Ok(c) = config(&dir) {
        out.push_str(&format!(
            "\n你的显示名称为 {}。自驱级别 {}，自主补测 {}，小修 {}。observe_only 时仅观察汇报。\n",
            c["name"],
            c["auto_drive_level"].as_str().unwrap_or_default(),
            c["allow_auto_fix_tests"],
            c["allow_auto_small_patch"]
        ));
    }
    for (name, limit) in [("AGENT.md", 800), ("SOP.md", 900)] {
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
        let mut c = config(&dir)?;
        if let Some(input) = body {
            cas(&c, input)?;
            for (k, v) in input.as_object().ok_or_else(|| bad("expected object"))? {
                match k.as_str() {
                    "auto_audit_on_delivery" | "reflection_enabled" | "allow_auto_fix_tests" | "allow_auto_small_patch"
                        if v.is_boolean() => {}
                    "auto_drive_level" if v == "l1_safe" || v == "observe_only" => {}
                    "architecture_smell_fix_threshold" | "signal_batch_threshold"
                        if v.as_u64().is_some_and(|n| n > 0 && n <= 10000) => {}
                    "reflection_cron" if Cron::parse(v.as_str().unwrap_or("")).is_ok() => {}
                    "name" | "avatar" => {}
                    "avatar_image"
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
            save_config(&dir, &mut c)?;
        }
        super::pa_identity::decorate(&dir, &mut c);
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
pub(crate) async fn request(ctx: Arc<Ctx>, method: &str, path: &str, body: Value) -> Result<Value> {
    let hub = ctx.node_hub.lock().upgrade().ok_or_else(|| {
        Error(
            StatusCode::SERVICE_UNAVAILABLE,
            "PA host unavailable".into(),
        )
    })?;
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
                value.as_object_mut().unwrap().remove("brief_claim_date");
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
            v["name"] == "PA"
                && v["avatar"].is_null()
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
            v["sop_rules_count"],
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
    use super::*;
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
}
