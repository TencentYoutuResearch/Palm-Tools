//! Authoritative package policy. An empty selection is deliberately not global.
use super::{files, Hub};
use crate::messaging::bots;
use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::{fs, path::Path};

pub(crate) fn effective<'a>(source: &'a Value, key: Option<&str>) -> &'a Value {
    if let Some(row) = key.and_then(|k| source["packageScopes"].get(k)) {
        return row.get("installScope").unwrap_or(row);
    }
    &source["installScope"]
}

pub(crate) fn allowed(scope: &Value, bot: Option<&str>, child: bool) -> bool {
    scope.is_null()
        || scope["mode"] == "all"
        || (scope["mode"] == "selected"
            && (!child || scope["inheritToChildren"] == true)
            && bot.is_some_and(|id| {
                scope["botIds"]
                    .as_array()
                    .is_some_and(|ids| ids.iter().any(|v| v == id))
            }))
}

fn normalized(scope: &Value) -> Value {
    json!({"mode":scope.get("mode").cloned().unwrap_or(json!("all")),
        "botIds":scope["botIds"].as_array().cloned().unwrap_or_default(),
        "inheritToChildren":scope["inheritToChildren"] == true,"includeNonBot":false})
}

pub(super) fn update(
    hub: &Hub,
    source: &mut Value,
    input: &Value,
    key: Option<&str>,
) -> Result<()> {
    if let Some(key) = key {
        if key.is_empty()
            || key.contains('\\')
            || Path::new(key).components().any(|part| {
                !matches!(
                    part,
                    std::path::Component::Normal(_) | std::path::Component::CurDir
                )
            })
        {
            bail!("invalid package path");
        }
        if source["release"].is_string()
            && !source["packages"]
                .as_array()
                .is_some_and(|rows| rows.iter().any(|p| p["path"] == key))
        {
            bail!("unknown package");
        }
        if input.get("installScope").is_some_and(Value::is_null) || input["inheritSource"] == true {
            if let Some(scopes) = source["packageScopes"].as_object_mut() {
                scopes.remove(key);
            }
            return Ok(());
        }
    }
    let patch = input
        .get("installScope")
        .or_else(|| input.get("scope").filter(|v| v.is_object()))
        .unwrap_or(input);
    if !patch.is_object()
        || !["mode", "botIds", "inheritToChildren", "scope"]
            .iter()
            .any(|key| patch.get(key).is_some())
    {
        bail!("invalid install scope");
    }
    let mut scope = normalized(effective(source, key));
    for field in ["mode", "botIds", "inheritToChildren"] {
        if let Some(v) = patch.get(field) {
            scope[field] = v.clone();
        }
    }
    if let Some(alias) = input["scope"].as_str() {
        scope["mode"] = json!(match alias {
            "global" | "all" => "all",
            "bots" | "selected" => "selected",
            "disabled" => {
                scope["botIds"] = json!([]);
                "selected"
            }
            _ => bail!("invalid scope"),
        });
        if let Some(key) = key {
            if let Some(disabled) = source["disabledPackages"].as_array_mut() {
                disabled.retain(|v| v != key);
            }
        }
    }
    if !matches!(scope["mode"].as_str(), Some("selected" | "all"))
        || !scope["inheritToChildren"].is_boolean()
    {
        bail!("invalid install scope");
    }
    let (_, roster) = bots::roster(hub)?;
    let mut ids = vec![];
    for id in scope["botIds"]
        .as_array()
        .context("botIds must be an array")?
    {
        if !roster.bots.iter().any(|b| id == &b.id) {
            bail!("unknown bot");
        }
        if !ids.contains(id) {
            ids.push(id.clone());
        }
    }
    scope["botIds"] = json!(ids);
    if let Some(key) = key {
        source["packageScopes"][key] = scope;
    } else {
        source["installScope"] = scope;
    }
    Ok(())
}

/// Partition once, before any installer sees the snapshot. In particular the
/// legacy `plugins` field remains safe for an unscoped launch consumer.
pub(super) fn split(source: &mut Value, skills: &mut Vec<Value>, plugins: &mut Value) {
    let global = |row: &Value| allowed(effective(source, row["packageKey"].as_str()), None, false);
    let mut staged = json!({});
    for (kind, rows) in plugins.as_object_mut().unwrap() {
        let rows = rows.as_array_mut().unwrap();
        staged[kind] = json!(rows.iter().filter(|r| !global(r)).collect::<Vec<_>>());
        rows.retain(global);
    }
    let selected = json!(skills.iter().filter(|r| !global(r)).collect::<Vec<_>>());
    let inventory = json!(skills);
    skills.retain(global);
    source["stagedPlugins"] = staged;
    source["stagedSkills"] = selected;
    source["skillInventory"] = inventory;
}

pub(crate) fn watch_needs_overlay(hub: &Hub, id: &str) -> Result<bool> {
    let state = super::state(hub)?;
    Ok(state["sources"].as_array().unwrap().iter().any(|s| {
        let restricted = |key| {
            let scope = effective(s, key);
            allowed(scope, Some(id), false) && !allowed(scope, Some(id), true)
        };
        restricted(None)
            || s["packages"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|pkg| pkg["enabled"] != false && restricted(pkg["path"].as_str()))
    }))
}

pub(crate) fn prune(value: &mut Value, id: &str) -> bool {
    let mut changed = false;
    let mut remove = |scope: &mut Value| {
        if let Some(ids) = scope.get_mut("botIds").and_then(Value::as_array_mut) {
            let count = ids.len();
            ids.retain(|v| v != id);
            changed |= ids.len() != count;
        }
    };
    for s in value["sources"].as_array_mut().into_iter().flatten() {
        if let Some(scope) = s.get_mut("installScope") {
            remove(scope);
        }
        if let Some(rows) = s.get_mut("packageScopes").and_then(Value::as_object_mut) {
            for scope in rows.values_mut() {
                if let Some(inner) = scope.get_mut("installScope") {
                    remove(inner);
                } else {
                    remove(scope);
                }
            }
        }
    }
    changed
}

fn conflicts(source: &Value, roster: &bots::Roster) -> Vec<Value> {
    let mut result = vec![];
    let legacy;
    let inventory = if let Some(rows) = source["skillInventory"].as_array() {
        rows
    } else {
        legacy = source["skills"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(|name| {
                let key = source["packages"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|p| p["path"].as_str())
                    .filter(|k| {
                        *k == "." || name.starts_with(&format!("{}--", k.replace('/', "--")))
                    })
                    .max_by_key(|k| k.len());
                json!({"name":name,"packageKey":key})
            })
            .collect::<Vec<_>>();
        &legacy
    };
    for skill in inventory {
        let key = skill["packageKey"].as_str();
        let Some(name) = skill["name"].as_str() else {
            continue;
        };
        let managed = format!("{}--{name}", source["id"].as_str().unwrap_or_default());
        for bot in &roster.bots {
            if !allowed(effective(source, key), Some(&bot.id), false) {
                continue;
            }
            for copy in &bot.skills {
                if copy.slug == managed || copy.slug == name.rsplit("--").next().unwrap_or(name) {
                    result.push(json!({"sourceId":source["id"],"packageKey":key,"botId":bot.id,
                        "slug":copy.slug,"skillSlug":copy.slug,"name":copy.name,"kind":"duplicate-skill"}));
                }
            }
        }
    }
    result
}

fn display(row: &mut Value) {
    row["scope"] = json!(if row["enabled"] == false {
        "disabled"
    } else if row["installScope"]["mode"] == "all" {
        "global"
    } else if row["installScope"]["botIds"]
        .as_array()
        .is_some_and(Vec::is_empty)
    {
        "disabled"
    } else {
        "bots"
    });
    for key in ["botIds", "inheritToChildren", "includeNonBot"] {
        row[key] = row["installScope"][key].clone();
    }
}

pub(super) fn project(source: &mut Value, roster: &bots::Roster) {
    let scope = normalized(&source["installScope"]);
    source["installScope"] = scope;
    if !source["packageScopes"].is_object() {
        source["packageScopes"] = json!({});
    }
    let status = |scope: &Value, enabled: bool| {
        let mut rows = json!({});
        for bot in &roster.bots {
            if enabled && allowed(scope, Some(&bot.id), false) {
                let state = if source["error"].is_string() {
                    "error"
                } else if source["release"].is_null() {
                    "pending"
                } else if scope["mode"] == "selected" {
                    "staged"
                } else {
                    "global"
                };
                rows[&bot.id] = json!({"state":state,"error":source["error"]});
            }
        }
        rows
    };
    let conflicts = conflicts(source, roster);
    let mut packages = source["packages"].as_array().cloned().unwrap_or_default();
    let mut statuses = status(
        &source["installScope"],
        packages.is_empty()
            || source["skillInventory"]
                .as_array()
                .is_some_and(|rows| rows.iter().any(|skill| skill["packageKey"].is_null())),
    );
    for pkg in &mut packages {
        let scope = normalized(effective(source, pkg["path"].as_str()));
        let rows = status(&scope, pkg["enabled"] != false);
        for (id, row) in rows.as_object().unwrap() {
            statuses[id] = row.clone();
        }
        pkg["installScope"] = scope;
        display(pkg);
        pkg["botSyncStatus"] = rows;
        pkg["conflicts"] = json!(conflicts
            .iter()
            .filter(|c| c["packageKey"] == pkg["path"])
            .collect::<Vec<_>>());
    }
    source["botSyncStatus"] = statuses;
    display(source);
    source["conflicts"] = json!(conflicts);
    if source["packages"].is_array() {
        source["packages"] = json!(packages);
    }
}

/// Only archive a duplicate still present in the roster and the active release.
/// Never recurse through a user skill link or delete a hand-authored folder.
pub(super) fn resolve(hub: &Hub, value: &Value, input: &Value) -> Result<()> {
    if input["strategy"]
        .as_str()
        .is_some_and(|s| s != "prefer-plugin")
    {
        bail!("unsupported strategy");
    }
    let _lock = hub.gate.lock();
    let (revision, mut roster) = bots::roster(hub)?;
    let id = input["botId"].as_str().context("botId required")?;
    let slug = input["skillSlug"]
        .as_str()
        .or(input["slug"].as_str())
        .context("skillSlug required")?;
    let source = value["sources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == input["id"] || s["id"] == input["sourceId"])
        .context("source not found")?;
    if !conflicts(source, &roster).iter().any(|c| {
        c["botId"] == id
            && c["slug"] == slug
            && (input["packageKey"].is_null()
                || c["packageKey"] == input["packageKey"]
                || c["packageKey"].is_null()
                    && (input["packageKey"] == "." || input["packageKey"] == source["id"]))
    }) {
        bail!("技能冲突已变更，请刷新后重试");
    }
    let root = roster.root();
    let bot = roster
        .bots
        .iter_mut()
        .find(|b| b.id == id)
        .context("unknown bot")?;
    let home = bot.home(&root);
    let store = home.join(".kode/skills");
    let copy = store.join(slug);
    let backup = store.join(format!(".conflict-{}", uuid::Uuid::new_v4()));
    let canonical_home = home.canonicalize()?;
    if !store.canonicalize()?.starts_with(&canonical_home) || !fs::symlink_metadata(&copy)?.is_dir()
    {
        bail!("非托管技能目录");
    }
    let mut links = vec![];
    for dir in [
        ".claude/skills",
        ".agents/skills",
        ".cursor/skills",
        ".codebuddy/skills",
    ] {
        let path = home.join(dir).join(slug);
        if path
            .parent()
            .and_then(|p| p.canonicalize().ok())
            .is_some_and(|p| p.starts_with(&canonical_home))
            && path.is_symlink()
            && path.canonicalize()? == copy.canonicalize()?
        {
            links.push(json!({"path":path,"to":fs::read_link(&path)?}));
        }
    }
    bot.skills.retain(|s| s.slug != slug);
    bot.updated_at = crate::now_ms();
    files::replace(&links, &[], || {
        fs::rename(&copy, &backup)?;
        if let Err(err) = hub.store.save_document("bots", revision, json!(roster)) {
            fs::rename(&backup, &copy)?;
            return Err(err.into());
        }
        Ok(())
    })
}

pub(crate) fn runtime(home: &Path, id: &str) -> Result<std::path::PathBuf> {
    if !files::id(id) {
        bail!("invalid bot id");
    }
    let root = home.join(".kode/bots-runtime");
    if home.join(".kode").is_symlink() || root.is_symlink() {
        bail!("invalid runtime directory");
    }
    Ok(root.join(id))
}
