use crate::avatar_assets::{DEFAULT_PA_AVATAR, DEFAULT_PA_NAME};
use super::{
    pa_home::{bad, hash, read, Result},
    session_visibility::{valid_gallery_id, AvatarImages},
    Hub,
};
use serde_json::{json, Value};
use std::{fs, path::Path};

pub(super) fn normalize(c: &mut Value) -> Result<()> {
    let name = c
        .get("name")
        .map_or(Some(DEFAULT_PA_NAME), Value::as_str)
        .ok_or_else(|| bad("invalid name"))?
        .trim();
    if name.chars().count() > 80 {
        return Err(bad("name exceeds 80 characters"));
    }
    c["name"] = json!(if name.is_empty() { DEFAULT_PA_NAME } else { name });
    let avatar = match c.get("avatar") {
        None => DEFAULT_PA_AVATAR,
        Some(Value::Null) => "",
        Some(Value::String(s)) => s.trim(),
        Some(_) => return Err(bad("invalid avatar")),
    };
    // Gallery uploads stay opaque keys. Never accept a host file path from
    // a config patch. Small inline avatars use the same bounded image store.
    if avatar.starts_with("data:image/") {
        if avatar.len() > 512 * 1024 || crate::session_images::from_data_url(avatar).is_none() {
            return Err(bad("invalid inline avatar"));
        }
    } else if !avatar.is_empty()
        && (avatar.len() > 256 || !valid_gallery_id(avatar) || avatar.chars().any(char::is_control))
    {
        return Err(bad("invalid gallery avatar"));
    }
    c["avatar"] = json!((!avatar.is_empty()).then_some(avatar));
    Ok(())
}

fn image(dir: &Path, id: &str, images: &AvatarImages) -> Option<Value> {
    let live = images.resolve(id).1;
    let cache = dir.join("avatars");
    if cache.is_symlink() {
        return live;
    }
    let stem = hash(id);
    for ext in ["png", "jpg", "webp", "gif"] {
        let file = cache.join(format!("{stem}.{ext}"));
        if file.is_symlink() {
            continue;
        }
        if let Some(value) = &live {
            if value["size"].as_u64()? > 4 * 1024 * 1024 {
                return live;
            }
            let source =
                crate::session_images::root().join(format!("{}.{ext}", value["id"].as_str()?));
            if source.is_file() && fs::create_dir_all(&cache).is_ok() {
                if fs::read(&file).ok() != fs::read(&source).ok() {
                    let tmp = cache.join(format!(".{}.tmp", uuid::Uuid::new_v4()));
                    if fs::copy(source, &tmp).is_ok() {
                        let _ = fs::rename(tmp, file);
                    }
                }
                break;
            }
        } else if file.metadata().is_ok_and(|m| m.len() <= 4 * 1024 * 1024) {
            if let Some(value) = crate::session_images::from_reference(file.to_str()?, None, None) {
                return Some(value);
            }
        }
    }
    live
}

pub(super) fn decorate(dir: &Path, c: &mut Value) {
    c["avatar_image"] =
        json!(c["avatar"]
            .as_str()
            .and_then(|id| image(dir, id, &AvatarImages::configured())));
    let sop = read(dir, "SOP.md").unwrap_or_default();
    c["sop_rules_count"] = json!(sop
        .lines()
        .map(str::trim)
        .filter(|line| {
            if let Ok(rule) = serde_json::from_str::<Value>(line) {
                return ["trigger_scenario", "user_why", "alter_ego_sop"]
                    .iter()
                    .all(|k| rule[k].as_str().is_some_and(|s| !s.trim().is_empty()));
            }
            ["- ", "* ", "+ "].iter().any(|prefix| {
                line.strip_prefix(prefix)
                    .is_some_and(|s| !s.trim().is_empty())
            }) || line
                .split_once(". ")
                .is_some_and(|(n, s)| n.parse::<usize>().is_ok() && !s.trim().is_empty())
        })
        .count());
}

/// DSH stores scene visibility in the shared session index, independently
/// of PA settings. Only project a still via the authenticated image store.
/// A standalone bridge has no Hub to read that document from, so it keeps the
/// default "still" mode while still projecting the gallery/session artwork.
pub(super) fn project_scene(hub: Option<&Hub>, c: &mut Value) {
    let index = hub.and_then(|hub| hub.store.shared_document("session-index").ok());
    let mode = index.as_ref()
        .and_then(|doc| doc["value"]["presentation"]["interface"]["avatarBackground"].as_str())
        .filter(|mode| matches!(*mode, "off" | "still" | "motion"))
        .unwrap_or("still");
    c["background_display"] = json!(mode);
    c["background_image"] = if mode == "off" {
        Value::Null
    } else {
        let images = AvatarImages::configured();
        c["avatar"].as_str()
            .filter(|key| valid_gallery_id(key))
            .and_then(|key| images.resolve(key).0)
            .and_then(|id| images.named_image(&id, "background"))
            .unwrap_or(Value::Null)
    };
}

pub(super) fn name(ctx: &crate::Ctx) -> String {
    let hub = ctx.node_hub.lock().upgrade();
    let dir = match hub {
        Some(hub) => super::pa_home::ensure_pa_home(&hub),
        None => super::pa_home::standalone_home(ctx),
    };
    dir.ok()
        .and_then(|dir| super::pa_home::config(&dir).ok())
        .and_then(|c| c["name"].as_str().map(str::to_owned))
        .unwrap_or_else(|| DEFAULT_PA_NAME.into())
}
/// A desktop-engine bridge can serve `/api/v1/pa/state` before (or without) a
/// messaging Hub. Its identity is still `~/.kode/pa/pa.json`, so never let a
/// missing Hub replace the owner's name/avatar/wallpaper with hard-coded
/// defaults on the wire.
pub(super) fn project(hub: Option<&Hub>, disk_dir: Option<&Path>, out: &mut Value) {
    let c = hub
        .and_then(|h| super::pa_home::resource(h, "config", None).ok())
        .or_else(|| disk_dir.and_then(|dir| super::pa_home::disk_config(dir).ok()))
        .unwrap_or_else(|| {
            json!({"name":DEFAULT_PA_NAME,"avatar":DEFAULT_PA_AVATAR,"sop_rules_count":0})
        });
    for k in ["name", "avatar", "avatar_image", "background_image", "background_display", "sop_rules_count"] {
        out[k] = c[k].clone();
        out["pa_state"][k] = c[k].clone();
    }
}

pub(super) fn refresh_title(ctx: &std::sync::Arc<crate::Ctx>) {
    let Some(id) = super::pa_local::active_session_id(ctx) else {
        return;
    };
    let title = name(ctx);
    let ctx = ctx.clone();
    tokio::spawn(async move {
        let _ = crate::hosted_sessions::rename_session_route(
            axum::Extension(ctx),
            axum::extract::Path(id),
            axum::Json(json!({"title":title})),
        )
        .await;
    });
}
