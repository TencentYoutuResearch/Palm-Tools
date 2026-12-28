//! Resolve skill destinations from the Agent registry on the host that owns them.
use super::{extension_files::TARGETS, Hub};
use anyhow::Result;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::Path};

pub(super) struct Targets {
    pub paths: BTreeMap<String, String>,
    pub profiles: BTreeMap<String, String>,
    pub native_launch: BTreeMap<String, &'static str>,
    pub antigravity: BTreeMap<String, Value>,
}

pub(super) fn catalog(hub: &Hub, document: Option<&Value>) -> Result<Targets> {
    let local;
    let agents = if let Some(document) = document {
        document
    } else {
        local = hub.store.document("agents")?;
        &local
    };
    let mut paths = TARGETS
        .iter()
        .map(|(key, path)| (key.to_string(), path.to_string()))
        .collect::<BTreeMap<_, _>>();
    let mut profiles = BTreeMap::new();
    let mut antigravity = BTreeMap::new();
    let mut native_launch = TARGETS
        .iter()
        .filter_map(|(target, _)| launch_kind(target).map(|kind| (target.to_string(), kind)))
        .collect::<BTreeMap<_, _>>();
    for profile in agents["value"]["profiles"].as_array().into_iter().flatten() {
        if let (Some(id), Some((target, directory))) =
            (profile["id"].as_str(), for_profile(profile))
        {
            paths.insert(target.clone(), directory);
            if let Some(kind) = launch_kind_for_profile(profile) {
                native_launch.insert(target.clone(), kind);
            }
            if profile["type"] == "antigravity" {
                // Profiles using the same agy home share one native installation.
                antigravity.entry(target.clone()).or_insert_with(|| profile.clone());
            }
            profiles.insert(id.to_owned(), target);
        }
    }
    Ok(Targets {
        paths,
        profiles,
        native_launch,
        antigravity,
    })
}

fn configured_path(profile: &Value, key: &str, append_skills: bool) -> Option<String> {
    let value = profile["env"][key].as_str()?;
    let path = Path::new(value);
    if !path.is_absolute() {
        return None;
    }
    let directory = if append_skills {
        path.join("skills")
    } else {
        path.to_path_buf()
    };
    Some(directory.to_str()?.to_owned())
}

pub(super) fn for_profile(profile: &Value) -> Option<(String, String)> {
    let kind = profile["type"].as_str()?;
    if kind == "antigravity" {
        // agy discovers personal skills beside its own plugin registry.
        if let Some(home) = configured_path(profile, "HOME", false) {
            let directory = Path::new(&home).join(super::extension_antigravity::SKILLS);
            return Some((directory_target(kind, directory.to_str()?)?, directory.to_str()?.into()));
        }
        return Some((kind.into(), super::extension_antigravity::SKILLS.into()));
    }
    let executable = profile["executable"]
        .as_str()
        .and_then(|name| Path::new(name).file_stem())
        .and_then(|name| name.to_str());
    let family = match (kind, executable) {
        ("cursor", _) if profile["executable"].as_str()
            .is_some_and(|exe| kode_core::pty::is_grok_command(Path::new(exe))) => "grok",
        ("codex" | "custom", Some("tcodex")) => "tcodex",
        ("claude" | "custom", Some("tclaude")) => "tclaude",
        ("custom", Some("codex" | "claude" | "codebuddy" | "cursor-agent")) => {
            if executable == Some("cursor-agent") {
                "cursor"
            } else {
                executable?
            }
        }
        ("custom", _)
            if profile["protocol"] == "codex" && profile["env"]["CODEX_HOME"].is_string() =>
        {
            "codex"
        }
        _ => kind,
    };
    let config_variable = match family {
        "codex" | "tcodex" => "CODEX_HOME",
        "claude" | "tclaude" => "CLAUDE_CONFIG_DIR",
        "codebuddy" => "CODEBUDDY_CONFIG_DIR",
        "grok" => "GROK_HOME",
        _ => "",
    };
    let explicit = configured_path(profile, "KODE_SKILLS_DIR", false)
        .or_else(|| configured_path(profile, config_variable, true));
    let explicit = explicit.or_else(|| {
        if family != "grok" { return None; }
        let root = std::env::var_os("GROK_HOME")?;
        let path = Path::new(&root);
        path.is_absolute().then(|| path.join("skills").to_string_lossy().into_owned())
    });
    if let Some(directory) = explicit {
        // The path is part of the identity so editing an Agent cannot redirect an existing source.
        let native = launch_kind_for_profile(profile).unwrap_or("");
        return Some((directory_target(native, &directory)?, directory));
    }
    let directory = TARGETS.iter().find(|(target, _)| *target == family)?.1;
    Some((family.into(), directory.into()))
}

fn directory_target(kind: &str, directory: &str) -> Option<String> {
    let digest = Sha256::digest(serde_json::to_vec(&json!([kind, directory])).ok()?);
    Some(format!("directory-{digest:x}"))
}

pub(super) fn launch_kind(target: &str) -> Option<&'static str> {
    match target {
        "claude" | "tclaude" => Some("claude"),
        "codebuddy" => Some("codebuddy"),
        "cursor" | "grok" => Some("cursor"),
        _ => None,
    }
}

pub(super) fn launch_kind_for_profile(profile: &Value) -> Option<&'static str> {
    match profile["type"].as_str()? {
        "claude" => Some("claude"),
        "codebuddy" => Some("codebuddy"),
        "cursor" => Some("cursor"),
        // A generic adapter owns its own argv contract.
        _ => None,
    }
}
