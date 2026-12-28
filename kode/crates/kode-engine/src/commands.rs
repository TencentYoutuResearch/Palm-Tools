//! Tauri command —— 前端 invoke 的入口。
//!
//! 共享状态:`AppState.ctx: Arc<BridgeCtx>` 与 axum router 完全一份;
//! 任何在桌面 GUI 上做的会话改动也会自动反映给手机端 / 协议消费者。
//!
//! Phase 11.2 改造:spawn / write / resize / kill 走 `SessionTransport` trait。
//! 默认 endpoint = `Local`,与改造前行为完全一致;Phase 11.3 起前端可以传
//! `endpoint_id = Remote { id }` 让命令走远端。

use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use kode_bridge::avatar_assets::{avatar_root_dir, bundled_avatar_dir, bundled_gallery_id, BUNDLED_ARTWORK, MODEL_ARTWORK};
use kode_core::{config::BackendConfig, EndpointId, SessionId, SessionTransport, SpawnSpec};
use kode_core::process::HideConsole;
use serde::{Deserialize, Serialize};
use crate::host::{Channel, State};

use crate::bridge::events::EventEnvelope;
use crate::memory::MemoryHandle;
use crate::specops::SpecOpsSession;
use crate::state::{AppState, SessionByteBuffer};

pub async fn fetch_remote_device_image(
    device_id: Option<String>,
    image_id: String,
    manager: State<kode_bridge::cloud_sync::CloudSyncManager>,
) -> Result<serde_json::Value, String> {
    kode_bridge::remote_devices::call(
        &manager,
        kode_bridge::remote_devices::Request::Image { device_id, id: image_id },
    ).await
}

pub async fn specops_open(
    workspace: String,
    state: State<AppState>,
) -> Result<SpecOpsSession, String> {
    let manager = Arc::clone(&state.specops);
    let path = PathBuf::from(workspace);
    let token = state.ctx.token.as_ref().clone();
    let address = wait_for_bridge_addr(Arc::clone(&state.ctx.listen_addr)).await?;
    let port = address.port();
    crate::runtime::spawn_blocking(move || {
        manager.open(&path, &format!("http://127.0.0.1:{port}"), &token)
    })
    .await
    .map_err(|e| format!("SpecOps task failed: {e}"))?
}

pub async fn specops_init_git_workspace(workspace: String) -> Result<(), String> {
    let path = PathBuf::from(workspace);
    let canonical =
        std::fs::canonicalize(&path).map_err(|e| format!("invalid SpecOps workspace: {e}"))?;
    if !canonical.is_dir() {
        return Err("the selected SpecOps workspace is not a directory".into());
    }
    let output = crate::runtime::spawn_blocking(move || {
        std::process::Command::new("git")
            .hide_console()
            .arg("init")
            .arg("--")
            .arg(&canonical)
            .output()
    })
    .await
    .map_err(|e| format!("Git initialization task failed: {e}"))?
    .map_err(|e| format!("failed to launch git init: {e}"))?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if detail.is_empty() {
            format!("git init failed with {}", output.status)
        } else {
            format!("git init failed: {detail}")
        });
    }
    Ok(())
}

async fn wait_for_bridge_addr(
    listen_addr: Arc<parking_lot::Mutex<Option<SocketAddr>>>,
) -> Result<SocketAddr, String> {
    const ATTEMPTS: usize = 50;
    const RETRY_DELAY: Duration = Duration::from_millis(20);

    for _ in 0..ATTEMPTS {
        if let Some(address) = *listen_addr.lock() {
            return Ok(address);
        }
        tokio::time::sleep(RETRY_DELAY).await;
    }
    Err("kode bridge did not start; check whether KODE_BRIDGE_DISABLE is set".to_string())
}

/// P0.3 跨端三游标账本:GUI 切 tab 推 `seen`,Agent 消费推 `noted`。
/// 统一走进程内 bridge 的 `/api/v1/messaging/sessions/:id/cursor`;
/// 旧服务端 404 静默降级成 `null`(见 `transport/remote.rs`),不阻断 UI。
pub async fn get_session_cursor(
    session_id: String,
    state: State<AppState>,
) -> Result<Option<kode_protocol::CursorState>, String> {
    local_bridge_cursor(&state, &session_id, None).await
}

pub async fn advance_session_cursor(
    session_id: String,
    seen: Option<u64>,
    noted: Option<u64>,
    state: State<AppState>,
) -> Result<Option<kode_protocol::CursorState>, String> {
    let body =
        crate::transport::remote::cursor_advance_body(seen, noted).map_err(|e| e.to_string())?;
    local_bridge_cursor(&state, &session_id, Some(body)).await
}

/// 进程内 bridge 的 client 只建一次:与 `RemoteTransport` 共用同一 builder。
fn local_cursor_http_client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(crate::transport::remote::cursor_http_client)
}

/// 与 `RemoteTransport` 共用同一套 reqwest client / bearer token 机制:
/// GUI 进程内的 bridge 地址从 `listen_addr` 拿,token 从共享 `BridgeCtx` 拿。
async fn local_bridge_cursor(
    state: &State<AppState>,
    session_id: &str,
    advance: Option<serde_json::Value>,
) -> Result<Option<kode_protocol::CursorState>, String> {
    let address = wait_for_bridge_addr(Arc::clone(&state.ctx.listen_addr)).await?;
    let base = format!("http://127.0.0.1:{}", address.port());
    let token = state.ctx.token.as_ref().clone();
    crate::transport::remote::request_session_cursor(
        local_cursor_http_client(),
        &base,
        &token,
        session_id,
        advance,
    )
    .await
    .map_err(|e| e.to_string())
}

pub async fn specops_close(workspace: String, state: State<AppState>) -> Result<(), String> {
    let manager = Arc::clone(&state.specops);
    crate::runtime::spawn_blocking(move || manager.close(Path::new(&workspace)))
        .await
        .map_err(|e| format!("SpecOps task failed: {e}"))?
}

/// 探测本机有效的局域网 IPv4 地址。
///
/// 枚举所有网络接口,返回第一个非 loopback、非 link-local、且处于 UP 状态的 IPv4 地址。
/// 没有则 fallback 到 "127.0.0.1"。
fn detect_lan_ip() -> String {
    use local_ip_address::list_afinet_netifas;
    if let Ok(ifs) = list_afinet_netifas() {
        for (name, ip) in &ifs {
            if name.starts_with("utun") || name.starts_with("llw") || name.starts_with("anpi") {
                continue; // 跳过 VPN / 隧道 / 虚拟接口
            }
            let ip_str = ip.to_string();
            // 过滤掉 loopback (127.x) 和 link-local (169.254.x)
            if ip_str.starts_with("127.") || ip_str.starts_with("169.254.") {
                continue;
            }
            if ip_str.starts_with("192.168.")
                || ip_str.starts_with("10.")
                || (ip_str.starts_with("172.") && {
                    let second = ip_str
                        .split('.')
                        .nth(1)
                        .and_then(|s| s.parse::<u32>().ok())
                        .unwrap_or(0);
                    (16..=31).contains(&second)
                })
            {
                return ip_str;
            }
        }
        // 没有 RFC1918 私有地址,回退到任意非 loopback IPv4
        for (_name, ip) in &ifs {
            let ip_str = ip.to_string();
            if !ip_str.starts_with("127.") && !ip_str.starts_with("169.254.") {
                return ip_str;
            }
        }
    }
    "127.0.0.1".to_string()
}

#[derive(Debug, Serialize)]
pub struct BackendInfo {
    pub key: String,
    pub name: String,
    pub command: String,
    pub default_model: Option<String>,
    pub model_flag: Option<String>,
}

/// Settings 面板用的 backend 列表项 —— 比 `BackendInfo` 多一个 `enabled`,
/// 因为 Settings 要展示**全部**(含被关掉的)backend 及其开关状态。
/// `enabled` 是 `is_enabled()` 折算后的 bool(None / Some(true) → true),
/// 前端 toggle 写回时用 `backend_set_enabled` 写显式 true/false。
#[derive(Debug, Serialize)]
pub struct BackendListItem {
    pub read_only: bool,
    pub protocol: Option<String>,
    pub key: String,
    pub name: String,
    pub args: Vec<String>,
    pub model_flag: Option<String>,
    pub permission_mode_flag: Option<String>,
    pub command: String,
    pub default_model: Option<String>,
    pub enabled: bool,
}

#[derive(Debug, Serialize)]
pub struct AvatarSet {
    pub name: String,
    /// Four frame data URLs, ready to use as <img src="..."> on the frontend.
    pub frames: Vec<String>,
    /// Legacy gallery ids that were renamed to `name` in `.dsh-gallery.json`.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<String>,
    /// Optional scene background data URL (`background.{png,jpg,jpeg,webp}`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub background: Option<String>,
    /// Optional compact banner data URL (`banner.{png,jpg,jpeg,webp}`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub banner: Option<String>,
}

#[derive(Debug, Default, Serialize)]
pub struct AvatarLibrary {
    pub running: Vec<AvatarSet>,
    pub awaiting: Vec<AvatarSet>,
    pub idle: Vec<AvatarSet>,
    pub error: Vec<AvatarSet>,
    /// 用户可选的 avatar 池,独立于状态类别。
    /// 目录约定:`avatars/gallery/<id>/frame-01.png..frame-04.png`。
    /// tab 选定后前端记 avatarId,null/缺失 = 用 backend icon 作 fallback。
    pub gallery: Vec<AvatarSet>,
}

#[derive(Debug, Serialize)]
pub struct AvatarGenerationPrompt {
    pub prompt: String,
    pub skill_path: String,
    pub gallery_dir: String,
    pub locale: String,
}

const AVATAR_SKILL_RELATIVE_PATH: &str = "resources/skills/kode-generate-avatar/SKILL.md";
const AVATAR_SPLITTER_RELATIVE_PATH: &str = "scripts/split_avatar_sheets.py";

/// Build the request sent by the avatar picker's create button to the current CLI.
///
/// The skill is bundled as a Kode resource instead of installed into a specific
/// backend's home directory. Supplying its absolute path lets every local backend
/// load the same version while still writing generated avatars to Kode's config dir.
pub fn get_avatar_generation_prompt(
    locale: Option<String>,
) -> Result<AvatarGenerationPrompt, String> {
    let skill_path = avatar_skill_path()
        .ok_or_else(|| "Kode's built-in avatar generation skill is unavailable".to_string())?;
    let splitter_path = avatar_splitter_path(&skill_path);
    if !splitter_path.is_file() {
        return Err(format!(
            "Kode's built-in avatar splitter is unavailable: {}",
            splitter_path.display()
        ));
    }
    let avatar_root = avatar_root_dir()
        .ok_or_else(|| "cannot resolve Kode's avatar config directory".to_string())?;
    let gallery_dir = avatar_root.join("gallery");
    std::fs::create_dir_all(&gallery_dir)
        .map_err(|error| format!("create avatar gallery {}: {error}", gallery_dir.display()))?;

    let locale = resolve_avatar_prompt_locale(locale.as_deref());
    Ok(build_avatar_generation_prompt(
        skill_path,
        gallery_dir,
        locale,
    ))
}

fn resolve_avatar_prompt_locale(requested: Option<&str>) -> &'static str {
    match requested {
        Some("zh-CN") => "zh-CN",
        Some("en") => "en",
        _ => match crate::persistence::load().locale.as_deref() {
            Some("zh-CN") => "zh-CN",
            _ => "en",
        },
    }
}

fn build_avatar_generation_prompt(
    skill_path: PathBuf,
    gallery_dir: PathBuf,
    locale: &str,
) -> AvatarGenerationPrompt {
    let splitter_path = avatar_splitter_path(&skill_path);
    let skill_path = skill_path.to_string_lossy().into_owned();
    let splitter_path = splitter_path.to_string_lossy().into_owned();
    let gallery_dir = gallery_dir.to_string_lossy().into_owned();
    let prompt = if locale == "zh-CN" {
        format!(
            "请调用 Kode 内置技能 `$kode-generate-avatar` 为我生成自定义动态 avatar。当前界面语言是简体中文；技能的所有提问、进度说明和最终报告都必须使用简体中文。先完整读取 `{skill_path}` 并严格按技能执行；技能自带分割脚本为 `{splitter_path}`；最终 avatar 输出目录必须位于 `{gallery_dir}`。第一步必须先用简体中文询问我需要生成的人物名称，或人物形象/参考图；在我提供人物信息后，再询问画风和 avatar-id。若 `{gallery_dir}/all.png` 存在可优先作为版式参考；若不存在，不要阻塞，直接采用技能的 reference-free 3x3 + 2x2 quad 流程生成一张 36 小帧套图，再拆分为 running/01..06、error、idle、awaiting 共 36 帧并完成逐态目视检查和目录校验。"
        )
    } else {
        format!(
            "Use the built-in Kode skill `$kode-generate-avatar` to create a custom animated avatar for me. The current UI language is English; all questions, progress updates, and the final report must be in English. First read `{skill_path}` completely and follow it; the bundled splitter is `{splitter_path}`; the final avatar must be written under `{gallery_dir}`. Your first step must ask me in English for the character name or a character image/reference; only after I provide the character information should you ask for the style and avatar-id. If `{gallery_dir}/all.png` exists, prefer it as the layout reference; otherwise proceed with the skill's reference-free 3x3 + 2x2 quad workflow, generate one 36-frame sheet, split it into running/01..06, error, idle, and awaiting, then inspect and verify the directory."
        )
    };
    AvatarGenerationPrompt {
        prompt,
        skill_path,
        gallery_dir,
        locale: locale.to_string(),
    }
}

fn avatar_skill_path() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(root) = std::env::var_os("KODE_ENGINE_RESOURCES") {
        candidates.push(PathBuf::from(root).join(AVATAR_SKILL_RELATIVE_PATH));
    }
    if let Ok(executable) = std::env::current_exe() {
        if let Some(executable_dir) = executable.parent() {
            candidates.push(executable_dir.join(AVATAR_SKILL_RELATIVE_PATH));
            // macOS app bundle: Kode.app/Contents/MacOS/kode -> Contents/Resources/...
            if let Some(contents_dir) = executable_dir.parent() {
                candidates.push(
                    contents_dir
                        .join("Resources")
                        .join(AVATAR_SKILL_RELATIVE_PATH),
                );
            }
        }
    }
    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../deploy")
            .join(AVATAR_SKILL_RELATIVE_PATH),
    );
    candidates.into_iter().find(|path| path.is_file())
}

fn avatar_splitter_path(skill_path: &Path) -> PathBuf {
    skill_path
        .parent()
        .unwrap_or_else(|| Path::new(""))
        .join(AVATAR_SPLITTER_RELATIVE_PATH)
}

/// Load optional animated tab avatars from the user config directory.
///
/// Convention:
/// - macOS: `~/Library/Application Support/kode/avatars/running/01/frame-01.png`
/// - Linux: `~/.config/kode/avatars/running/01/frame-01.png`
/// - categories: `running`, `awaiting`, `idle`, `error`
/// - each set must contain frame-01 through frame-04 (PNG, SVG or WebP)
/// - a category can contain frames directly, or multiple nested variants
///
/// `KODE_AVATAR_DIR` overrides user storage. Only missing model artwork falls
/// back to the read-only bundle; videos are streamed by DSH, never inlined here.
pub fn list_avatar_library() -> AvatarLibrary {
    avatar_library_from(avatar_root_dir().as_deref(), bundled_avatar_dir().as_deref())
}

const MIB: u64 = 1024 * 1024;

/// Notifications need one still, even when the full library exceeds its budget.
pub fn resolve_bot_notification_avatar(avatar: &str) -> Option<String> {
    notification_avatar_from(avatar, avatar_root_dir().as_deref(), bundled_avatar_dir().as_deref())
}

fn notification_avatar_from(avatar: &str, root: Option<&Path>, bundled: Option<&Path>) -> Option<String> {
    let (renamed, hidden) = root.map(read_dsh_gallery_catalog).unwrap_or_default();
    let id = resolve_gallery_alias(avatar.trim(), &renamed)?;
    if hidden.contains(id) {
        return None;
    }
    let fallback = bundled.filter(|_| bundled_gallery_id(id));
    root.into_iter().chain(fallback).find_map(|root| {
        let dir = root.join(id);
        if root.join("gallery").is_symlink() || dir.is_symlink() || !dir.is_dir() {
            return None;
        }
        // Keep the URL below the desktop's 2,000,000 character limit.
        gallery_preview_dirs(&dir)
            .find_map(|folder| read_avatar_frame(&folder, 1, MIB))
            .map(|(url, _)| url)
    })
}

fn avatar_library_from(root: Option<&Path>, bundled: Option<&Path>) -> AvatarLibrary {
    // Raw bytes before base64 (~64 MiB total encoded). Reserve picker stills
    // separately so large animations and scene artwork cannot crowd them out.
    let mut previews = 16 * MIB;
    let mut animations = 24 * MIB;
    let mut media = 8 * MIB;
    let mut category = |state| {
        root.and_then(|dir| list_avatar_category(dir, state, &mut animations).ok())
            .unwrap_or_default()
    };
    let mut library = AvatarLibrary {
        running: category("running"),
        awaiting: category("awaiting"),
        idle: category("idle"),
        error: category("error"),
        gallery: Vec::new(),
    };
    let (renamed, hidden) = root.map(read_dsh_gallery_catalog).unwrap_or_default();
    // Each id has one ordered list of sources. Never append the bundled variant
    // to a user's animation, or mix different characters within a four-frame set.
    let mut sources = std::collections::BTreeMap::<String, Vec<PathBuf>>::new();
    if let Some(root) = root {
        for entry in std::fs::read_dir(root.join("gallery")).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if entry.file_type().is_ok_and(|t| t.is_dir()) && !name.starts_with('.') && !name.contains(".backup-") {
                sources.entry(format!("gallery/{name}")).or_default().push(entry.path());
            }
        }
    }
    if let Some(root) = bundled {
        for name in MODEL_ARTWORK
            .iter()
            .map(|(_, name)| *name)
            .chain(BUNDLED_ARTWORK.iter().copied())
        {
            let id = format!("gallery/{name}");
            let dir = root.join(&id);
            if dir.is_dir() && !dir.is_symlink() && !renamed.contains_key(&id) {
                sources.entry(id).or_default().push(dir);
            }
        }
    }
    for (id, dirs) in sources {
        let preview = if hidden.contains(&id) {
            None
        } else {
            dirs.iter().enumerate().find_map(|(i, dir)| {
                read_gallery_preview(dir, &id, &mut previews, &mut animations).map(|set| (i, set))
            })
        };
        for (state, target) in [
            ("running", &mut library.running),
            ("idle", &mut library.idle),
            ("awaiting", &mut library.awaiting),
            ("error", &mut library.error),
        ] {
            for (i, dir) in dirs.iter().enumerate() {
                // A single user still is a valid idle override too.
                if state == "idle" && preview.as_ref().is_some_and(|(index, _)| *index < i) {
                    break;
                }
                let state_dir = dir.join(state);
                if !state_dir.is_dir() {
                    continue;
                }
                let sets = read_avatar_sets(&state_dir, &id, &mut animations);
                if !sets.is_empty() {
                    target.extend(sets);
                    break;
                }
            }
        }
        if let Some((_, mut set)) = preview {
            set.aliases = aliases_for_gallery_id(&id, &renamed);
            set.background = dirs.iter().find_map(|dir| read_gallery_media(dir, "background", &mut media));
            set.banner = dirs.iter().find_map(|dir| read_gallery_media(dir, "banner", &mut media));
            library.gallery.push(set);
        }
    }
    library
}

fn list_avatar_category(root: &Path, category: &str, budget: &mut u64) -> Result<Vec<AvatarSet>, String> {
    let dir = root.join(category);
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    if let Some(set) = read_avatar_set(&dir, category, budget) {
        return Ok(vec![set]);
    }

    let mut dirs = std::fs::read_dir(&dir)
        .map_err(|e| format!("read avatar dir {}: {e}", dir.display()))?
        .filter_map(Result::ok)
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .collect::<Vec<_>>();
    dirs.sort_by_key(|e| e.file_name());

    let mut sets = Vec::new();
    for entry in dirs {
        let name = format!("{category}/{}", entry.file_name().to_string_lossy());
        if let Some(set) = read_avatar_set(&entry.path(), &name, budget) {
            sets.push(set);
        }
    }

    Ok(sets)
}

fn read_dsh_gallery_catalog(
    root: &Path,
) -> (
    std::collections::HashMap<String, String>,
    std::collections::HashSet<String>,
) {
    let Some(raw) = read_avatar_bytes(&root.join(".dsh-gallery.json"), 2 * MIB) else {
        return Default::default();
    };
    let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(&raw) else {
        return Default::default();
    };
    let renamed = parsed
        .get("renamed")
        .and_then(serde_json::Value::as_object)
        .map(|obj| {
            obj.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                .collect()
        })
        .unwrap_or_default();
    let hidden = parsed
        .get("hidden")
        .and_then(serde_json::Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    (renamed, hidden)
}

fn resolve_gallery_alias<'a>(
    mut id: &'a str,
    renamed: &'a std::collections::HashMap<String, String>,
) -> Option<&'a str> {
    // A bounded walk also rejects cycles. Validate catalog targets just like input.
    for _ in 0..32 {
        let name = id.strip_prefix("gallery/")?;
        if name.is_empty()
            || name.starts_with('.')
            || name.contains(".backup-")
            || name.contains(['/', '\\', '\0', ':'])
        {
            return None;
        }
        match renamed.get(id) {
            Some(next) => id = next,
            None => return Some(id),
        }
    }
    None
}

fn aliases_for_gallery_id(
    target_id: &str,
    renamed: &std::collections::HashMap<String, String>,
) -> Vec<String> {
    let mut out = Vec::new();
    for alias in renamed.keys() {
        if resolve_gallery_alias(alias, renamed) == Some(target_id) && alias != target_id {
            out.push(alias.clone());
        }
    }
    out.sort();
    out
}

fn read_avatar_bytes(path: &Path, max_bytes: u64) -> Option<Vec<u8>> {
    use std::io::Read;
    if max_bytes == 0 {
        return None;
    }
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || !(1..=max_bytes).contains(&meta.len()) {
        return None;
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    std::fs::File::open(path).ok()?.take(max_bytes + 1).read_to_end(&mut bytes).ok()?;
    (!bytes.is_empty() && bytes.len() as u64 <= max_bytes).then_some(bytes)
}

fn read_gallery_media(dir: &Path, stem: &str, budget: &mut u64) -> Option<String> {
    use base64::Engine;
    for (ext, mime) in [
        ("png", "image/png"),
        ("jpg", "image/jpeg"),
        ("jpeg", "image/jpeg"),
        ("webp", "image/webp"),
    ] {
        let path = dir.join(format!("{stem}.{ext}"));
        if let Some(bytes) = read_avatar_bytes(&path, (*budget).min(MIB)) {
            *budget -= bytes.len() as u64;
            let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
            return Some(format!("data:{mime};base64,{encoded}"));
        }
    }
    None
}

/// 读取 dir 下所有完整的 4 帧 avatar set。dir 直接含 frame-XX.png 时返回单套;
/// 否则遍历子目录(01/02/...)收集每个含 frame-XX.png 的变体。用于
/// gallery/<id>/<state>/ 下可能有多个变体子目录时 —— 全部返回,前端随机遍历切换。
/// 同一状态下的多套变体共用同一个 `name`(=avatarId),前端按 name 归组后随机切。
fn read_avatar_sets(dir: &Path, name: &str, budget: &mut u64) -> Vec<AvatarSet> {
    if let Some(set) = read_avatar_set(dir, name, budget) {
        return vec![set];
    }
    let mut entries: Vec<_> = match std::fs::read_dir(dir) {
        Ok(e) => e
            .filter_map(Result::ok)
            .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            .collect(),
        Err(_) => return Vec::new(),
    };
    entries.sort_by_key(|e| e.file_name());
    entries
        .iter()
        .filter_map(|entry| read_avatar_set(&entry.path(), name, budget))
        .collect()
}

/// Gallery artwork can be static. Match DSH's idle-first preview order.
fn gallery_preview_dirs(dir: &Path) -> impl Iterator<Item = PathBuf> {
    let idle = dir.join("idle");
    if idle.is_symlink() {
        return vec![dir.to_owned()].into_iter();
    }
    let mut variants: Vec<_> = std::fs::read_dir(&idle)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path())
        .collect();
    variants.sort();
    variants.insert(0, idle);
    variants.push(dir.to_owned());
    variants.into_iter()
}

fn read_gallery_preview(dir: &Path, name: &str, previews: &mut u64, animations: &mut u64) -> Option<AvatarSet> {
    gallery_preview_dirs(dir).find_map(|folder| read_avatar_frames(&folder, name, Some(previews), animations))
}

fn read_avatar_set(dir: &Path, name: &str, budget: &mut u64) -> Option<AvatarSet> {
    read_avatar_frames(dir, name, None, budget)
}

fn read_avatar_frame(dir: &Path, idx: usize, max_bytes: u64) -> Option<(String, u64)> {
    use base64::Engine;
    [("png", "png"), ("svg", "svg+xml"), ("webp", "webp")].into_iter().find_map(|(ext, mime)| {
        let path = dir.join(format!("frame-{idx:02}.{ext}"));
        let bytes = read_avatar_bytes(&path, max_bytes.min(2 * MIB))?;
        let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
        Some((format!("data:image/{mime};base64,{encoded}"), bytes.len() as u64))
    })
}

fn read_avatar_frames(
    dir: &Path,
    name: &str,
    mut preview: Option<&mut u64>,
    animations: &mut u64,
) -> Option<AvatarSet> {
    let mut frames = Vec::with_capacity(4);
    // Incomplete animation sets are discarded without spending the budget.
    let mut remaining = *animations;
    for idx in 1..=4 {
        let budget = if frames.is_empty() {
            preview.as_deref_mut().unwrap_or(&mut remaining)
        } else {
            &mut remaining
        };
        if let Some((url, size)) = read_avatar_frame(dir, idx, *budget) {
            *budget -= size;
            frames.push(url);
        } else if preview.is_none() {
            return None;
        }
    }
    *animations = remaining;
    (!frames.is_empty()).then(|| AvatarSet {
        name: name.to_string(),
        frames,
        aliases: Vec::new(),
        background: None,
        banner: None,
    })
}

pub async fn list_backends(state: State<AppState>) -> Result<Vec<BackendInfo>, String> {
    let catalog = crate::shared_agents::refresh(&state).await?;
    Ok(catalog
        .backends
        .iter()
        .filter(|(_, config)| config.is_enabled())
        .map(|(key, config)| BackendInfo {
            key: key.clone(),
            name: catalog
                .names
                .get(key)
                .cloned()
                .unwrap_or_else(|| key.clone()),
            command: config.command.clone(),
            default_model: config.default_model.clone(),
            model_flag: config.model_flag.clone(),
        })
        .collect())
}

/// Query the installed CLI at runtime instead of baking version-sensitive model IDs into the GUI.
pub async fn discover_backend_models(
    backend_key: String,
    force: Option<bool>,
    state: State<AppState>,
) -> Result<kode_bridge::model_discovery::ModelDiscoveryResult, String> {
    let backends = crate::shared_agents::refresh(&state).await?.backends;
    let cfg = backends
        .get(&backend_key)
        .ok_or_else(|| format!("backend '{backend_key}' not found"))?;
    kode_bridge::model_discovery::discover_models_with_config_cached(
        &backend_key,
        cfg,
        force.unwrap_or(false),
    )
    .await
}

/// Settings 面板用:返回**全部** backend(含被关掉的),附带 enabled。
/// enabled 取 config.toml 实时值(回落冷快照),所以开关后立刻正确。
pub async fn list_all_backends(state: State<AppState>) -> Result<Vec<BackendListItem>, String> {
    let catalog = crate::shared_agents::refresh(&state).await?;
    Ok(catalog
        .backends
        .iter()
        .map(|(key, config)| BackendListItem {
            read_only: catalog.read_only.contains(key),
            protocol: config.protocol.clone(),
            key: key.clone(),
            name: catalog
                .names
                .get(key)
                .cloned()
                .unwrap_or_else(|| key.clone()),
            command: config.command.clone(),
            args: config.args.clone(),
            default_model: config.default_model.clone(),
            model_flag: config.model_flag.clone(),
            permission_mode_flag: config.permission_mode_flag.clone(),
            enabled: config.is_enabled(),
        })
        .collect())
}

#[derive(Debug, Serialize)]
pub struct SpawnedSession {
    pub runtime_session_id: Option<String>,
    pub transport_kind: String,
    pub id: SessionId,
    pub backend_key: String,
    pub model: String,
    pub title: String,
    /// 子进程的 session uuid(若 backend 支持注入);恢复 / 持久化要带它
    pub session_id: Option<String>,
    /// 实际生效的 working directory(经 resolve_session_cwd 解析,前端无 cwd 入参时
    /// 仍能拿到落地路径用于状态栏展示)
    pub cwd: String,
    /// Phase 11.2:本 session 走的 transport endpoint。回给前端便于后续 invoke
    /// 直接路由到对应 transport(写入 / resize / kill 都要带)。
    pub endpoint_id: EndpointId,
}

/// 取出指定 endpoint 的 transport 引用。endpoint 没注册 → Err(给客户端可读字符串)。
fn get_transport(
    state: &AppState,
    endpoint_id: &EndpointId,
) -> Result<Arc<dyn SessionTransport>, String> {
    state
        .transports
        .lock()
        .get(endpoint_id)
        .cloned()
        .ok_or_else(|| format!("transport not registered: {endpoint_id}"))
}

/// 启动一个新 session(默认尺寸 80x24,前端 onMount 后会立即 resize)
pub async fn spawn_session(
    backend_key: String,
    cols: Option<u16>,
    rows: Option<u16>,
    cwd: Option<String>,
    resume_session_id: Option<String>,
    // 用户视角 permission mode 简称:`None` / `"default"` 不注入,`"bypass"` 翻译为
    // `bypassPermissions`,其它值原样透传给子进程(给高级用户保留 acceptEdits/plan)。
    permission_mode: Option<String>,
    // 用户在 BackendChooser 选定的 model;restore 时也会回填上次保存的 model。
    // None → 走 backend.default_model(老语义)。Some(_) → 注入 `--model <model>` 到子进程。
    model: Option<String>,
    // Phase 11.2:可选 endpoint;前端不传 = Local(向后兼容,改造前行为)
    endpoint_id: Option<EndpointId>,
    // Kode xterm 当前主题。`light` / `dark`;缺省时回退到持久化 GUI 主题。
    term_theme: Option<String>,
    transport_kind: Option<String>,
    system_prompt: Option<String>,
    auto_name: Option<bool>,
    memory_handle: State<Arc<MemoryHandle>>,
    state: State<AppState>,
) -> Result<SpawnedSession, String> {
    let endpoint_id = endpoint_id.unwrap_or(EndpointId::Local);
    // Tabs saved under a shadowed built-in key (`builtin-codex`) relaunch as the
    // native key; the returned backend_key migrates the tab.
    let backend_key = if matches!(endpoint_id, EndpointId::Local) {
        crate::shared_agents::refresh(&state)
            .await?
            .canonical_key(&backend_key)
            .to_owned()
    } else {
        backend_key
    };
    let transport = get_transport(&state, &endpoint_id)?;

    // cwd 解析仅对 Local endpoint 有意义。Remote 的 cwd 必须是 server 端绝对路径
    // (由 11.1.3 fs.list 让用户选),不能用本地 resolve_session_cwd 的 fallback 链。
    let cwd_path: Option<std::path::PathBuf> = match endpoint_id {
        EndpointId::Local => Some(resolve_session_cwd(cwd.as_deref(), &state)),
        EndpointId::Remote { .. } => cwd
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(std::path::PathBuf::from),
    };
    let bucket = match &endpoint_id {
        EndpointId::Local => "local",
        EndpointId::Remote { id } => id.as_str(),
    };
    let (cwd_path, memory_context) = match cwd_path {
        // Restoring history must not recreate a deleted workspace registration.
        Some(path)
            if resume_session_id
                .as_deref()
                .is_some_and(|id| !id.trim().is_empty()) =>
        {
            let memory =
                build_memory_context_if_local(&endpoint_id, &memory_handle, Some(&path), system_prompt.as_deref()).await;
            (Some(path), memory)
        }
        Some(path) => {
            let memory =
                build_memory_context_if_local(&endpoint_id, &memory_handle, Some(&path), system_prompt.as_deref());
            let path_string = path.to_string_lossy().into_owned();
            let (workspace, memory) = tokio::join!(
                crate::workbench_state::ensure_workspace(bucket, &path_string),
                memory,
            );
            (
                Some(std::path::PathBuf::from(workspace.map_err(|error| {
                    format!("Kode workspace registration failed: {error}")
                })?)),
                memory,
            )
        }
        None => {
            return Err("Select a workspace on the SSH server before creating a session".into())
        }
    };

    let model = sanitize_spawn_model(model);

    // A restored custom ACP Agent may not be present in the desktop cache yet.
    // Resolve its canonical configuration before selecting the transport.
    let acp_backend = if matches!(endpoint_id, EndpointId::Local)
        && transport_kind.as_deref() == Some("acp")
    {
        Some(crate::shared_agents::configuration(&backend_key, resume_session_id.as_deref()).await?)
    } else {
        None
    };
    let acp_spec = acp_backend.as_ref().and_then(|backend| backend.acp.clone()).or_else(|| state
        .ctx
        .backend_configs
        .read()
        .get(&backend_key)
        .and_then(|backend| backend.acp.clone()));
    let structured = uses_structured_transport(&endpoint_id, acp_spec.as_ref(), transport_kind.as_deref());
    if structured {
        let mut backend = acp_backend.ok_or("Missing ACP Agent configuration")?;
        if let Some(persona) = system_prompt.as_deref().filter(|s| !s.trim().is_empty()) {
            if let Some(args) = kode_core::session::inject_persona(
                &backend.args,
                backend.protocol_key(&backend_key),
                persona,
            ) {
                backend.args = args;
            }
        }
        let id = state.protocol_ctx.alloc_id();
        let cwd = cwd_path.as_deref().ok_or("Working directory is required")?;
        crate::workbench_state::connection().await.map_err(|e|e.to_string())?;
        let memory_enabled = kode_bridge::session_mcp::reserve_gui_session(id,&backend_key,cwd,model.as_deref(),resume_session_id.as_deref()).await.map_err(|e|e.to_string())?;
        let prompt_enabled = memory_enabled && crate::persistence::load().kode_memory_prompt_enabled.unwrap_or(true);
        backend.args = kode_core::session::inject_kode_memory_prompt(
            &backend.args,
            backend.protocol_key(&backend_key),
            cwd,
            prompt_enabled,
            memory_context.as_deref(),
        );
        let client = kode_bridge::acp::Client::start_with_memory(
            Arc::clone(&state.protocol_ctx),
            id,
            &backend,
            &backend_key,
            cwd,
            permission_mode.as_deref(),
            model.as_deref(),
            resume_session_id.as_deref(),
            memory_enabled,
            prompt_enabled,
        )
        .await?;
        let mut session = kode_core::session::Session::structured(
            id,
            &backend_key,
            &backend.command,
            cwd,
            client.session_id(),
            client
                .current_model()
                .or(model.clone())
                .or(backend.default_model.clone())
                .unwrap_or_else(|| "auto".into()),
        );
        session.backend_protocol = backend.protocol_key(&backend_key).into();
        session.launch_config = backend.clone();
        let result = SpawnedSession {
            transport_kind: "acp".into(),
            runtime_session_id: Some(format!("gui:{}:{id}", std::process::id())),
            id,
            backend_key: backend_key.clone(),
            model: session.state.model.clone(),
            title: session.state.title.clone(),
            session_id: session.session_id.clone(),
            cwd: cwd.to_string_lossy().into_owned(),
            endpoint_id,
        };
        state.ctx.sessions.lock().insert(id, session);
        state.protocol_ctx.acp.insert(id, client);
        state.ctx.bus.emit(kode_bridge::EventEnvelope::new(id, "session.created", serde_json::json!({"id":id,"backend_key":backend_key,"title":result.title,"model":result.model,"cwd":result.cwd,"session_uuid":result.session_id,"transport_kind":"acp","status":"idle"})));
        return Ok(result);
    }
    // Resolve the same naming policy used by the DSH creator. Carry it to the
    // execution host so SSH sessions use their own Agent and model.
    let naming_prompt = if auto_name == Some(true) && resume_session_id.is_none() {
        let settings = crate::backend_runtime::call("/integrations", None).await.ok();
        Some(kode_bridge::session_naming::naming_rule(settings.as_ref().and_then(|s| s["session_naming_prompt"].as_str())).to_owned())
    } else { None };
    let spec = SpawnSpec {
        naming_prompt,
        backend_key: backend_key.clone(),
        cols: cols.unwrap_or(80),
        rows: rows.unwrap_or(24),
        cwd: cwd_path,
        resume_session_uuid: resume_session_id,
        permission_mode,
        model,
        memory_context,
        system_prompt,
        terminal_dark: Some(crate::term_theme::resolve_terminal_dark(
            term_theme.as_deref(),
        )),
    };

    let spawned = transport.spawn(spec).await.map_err(String::from)?;

    Ok(SpawnedSession {
        runtime_session_id: matches!(endpoint_id, EndpointId::Local)
            .then(|| format!("gui:{}:{}", std::process::id(), spawned.id)),
        transport_kind: "pty".into(),
        id: spawned.id,
        backend_key: spawned.backend_key,
        model: spawned.model,
        title: spawned.title,
        session_id: spawned.session_uuid,
        cwd: spawned.cwd,
        endpoint_id,
    })
}

fn uses_structured_transport(
    endpoint_id: &EndpointId,
    acp: Option<&kode_core::config::AcpSpec>,
    transport_kind: Option<&str>,
) -> bool {
    // ACP is opt-in; ordinary new tabs keep the CLI's own TUI on the PTY path.
    matches!(endpoint_id, EndpointId::Local) && acp.is_some() && transport_kind == Some("acp")
}

fn sanitize_spawn_model(model: Option<String>) -> Option<String> {
    model.and_then(|m| {
        let cleaned = kode_core::model_alias::sanitize_model_name(&m);
        let cleaned = cleaned.trim();
        if cleaned.is_empty() || cleaned == "auto" {
            None
        } else {
            Some(cleaned.to_string())
        }
    })
}

// 本地 backend 列表和 spawn 统一读取可刷新的 runtime snapshot。Remote 端
// backend 列表通过 RemoteTransport 的 HTTP `GET /api/v1/backends` 拉,不走这里。
#[allow(dead_code)]
fn _phase_11_marker(_b: &BackendConfig) {}

/// Local startup uses the same reviewed, scoped and size-bounded context as
/// MCP. Include IDs so an Agent can verify a rule or give targeted feedback.
async fn build_memory_context(
    handle: &Arc<MemoryHandle>,
    cwd: Option<&Path>,
    hint: Option<&str>,
) -> Option<String> {
    let cwd = cwd?;
    let project = kode_memory::runtime_context::project_scope(&handle.root, cwd).ok().flatten();
    let scopes = project.into_iter().chain(std::iter::once("shared".to_owned())).collect::<Vec<_>>();
    // Active git-changed files and a bounded launch hint make the startup
    // snapshot task/path aware, matching the DSH runtime's memory_context call.
    let active = kode_memory::store::active_paths(cwd);
    let current_path = active.first().map(String::as_str);
    let query = hint
        .map(|text| text.chars().take(256).collect::<String>())
        .filter(|text| !text.trim().is_empty());
    let hits = handle
        .store
        .lock()
        .await
        .memory_context(&scopes, query.as_deref(), current_path, 6)
        .ok()?;
    if hits.is_empty() {
        return None;
    }
    let rows = hits.iter().map(|h| serde_json::json!({
        "id":h.id,"scope":h.scope,"kind":h.kind,"snippet":h.snippet
    })).collect::<Vec<_>>();
    Some(serde_json::to_string(&rows).ok()?.replace('<', "\\u003c"))
}

async fn build_memory_context_if_local(
    endpoint_id: &EndpointId,
    handle: &Arc<MemoryHandle>,
    cwd: Option<&Path>,
    hint: Option<&str>,
) -> Option<String> {
    if matches!(endpoint_id, EndpointId::Local)
        && crate::persistence::load().kode_memory_prompt_enabled.unwrap_or(true)
    {
        build_memory_context(handle, cwd, hint).await
    } else {
        None
    }
}

/// 解析 session cwd:显式参数 > GUI 持久化的 session_cwd_override > KODE_CWD env
/// > 进程 current_dir > $HOME > "/"
fn resolve_session_cwd(explicit: Option<&str>, state: &AppState) -> std::path::PathBuf {
    if let Some(p) = explicit {
        let trimmed = p.trim();
        if !trimmed.is_empty() {
            return std::path::PathBuf::from(trimmed);
        }
    }
    if let Some(p) = state.ctx.session_cwd_override.lock().clone() {
        return p;
    }
    if let Ok(p) = std::env::var("KODE_CWD") {
        if !p.trim().is_empty() {
            return std::path::PathBuf::from(p);
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        if cwd != std::path::Path::new("/") {
            return cwd;
        }
    }
    if let Some(home) = dirs::home_dir() {
        return home;
    }
    std::path::PathBuf::from("/")
}

/// 前端订阅某个 session 的字节流。
///
/// 返回 spawn 至订阅建立前积累的原始 PTY 字节。`pending` 的取出与 channel 安装
/// 在同一把锁内完成,因此其后的字节只会进入新 channel,不存在 snapshot → live
/// 之间的丢包窗口。前端必须先回放返回值,再消费订阅建立期间排队的 channel 消息。
pub async fn subscribe_session_bytes(
    id: SessionId,
    on_bytes: Channel<Vec<u8>>,
    subscription_id: String,
    state: State<AppState>,
) -> Result<Vec<u8>, String> {
    let mut g = state.ctx.byte_buffers.lock();
    let buf = g.entry(id).or_insert_with(SessionByteBuffer::new);
    let initial = buf.take_initial_bytes();
    buf.channel = Some(on_bytes);
    buf.subscriber_id = Some(subscription_id);
    Ok(initial)
}

/// 前端 Terminal 组件销毁时取消字节流订阅。
pub async fn unsubscribe_session_bytes(
    id: SessionId,
    subscription_id: String,
    state: State<AppState>,
) -> Result<(), String> {
    if let Some(buf) = state.ctx.byte_buffers.lock().get_mut(&id) {
        buf.unsubscribe_if_current(&subscription_id);
    }
    Ok(())
}

/// 写入按键到 PTY。
///
/// **必须是同步命令(`fn`,不是 `async fn`)**!
/// xterm.js 的 `onData` 每个字符触发一次,快速连打时前端会连发多次 `invoke`。
/// Tauri 2 的 async 命令通过 `crate::runtime::spawn` 派发到 multi-thread
/// tokio runtime,**多个 task 并发抢 `sessions.lock()`,执行顺序不保证** —
/// 打 "qwer" 可能以 "qewr" / "qrwe" 顺序写到 PTY,echo 回来 vt100 渲染就乱了
/// (典型现象:快打四个字母只显示其中两三个)。
///
/// 同步命令在 IPC 接收线程上**严格按 invoke 顺序串行执行**,且写字节本身是
/// 微秒级,不需要 async。改 sync 后顺序确定、无锁竞争。
///
/// **Phase 11.2 路由**:
/// - Local endpoint:同步 + 直接走 `ctx.sessions` 写 PTY(保留 sync 顺序保证)
/// - Remote endpoint:必须 async(HTTP POST),由 [`write_input_remote`] 处理
///
/// 前端的写法:本地 tab 调 `write_input`,远端 tab 调 `write_input_remote`。
/// 这种"按 endpoint 分两个命令"的拆法看着丑,但是是 Phase 11 不变量 #1
/// (本地 tab 不走协议层)的代价 — 物理上 sync/async 不能同居一个命令。
pub fn write_input(
    id: SessionId,
    bytes: Vec<u8>,
    state: State<AppState>,
) -> Result<(), String> {
    if let Some(client) = state.protocol_ctx.acp.get(id) {
        return if bytes == [3] || bytes == [27] {
            client.cancel()
        } else {
            Err("Use the structured session composer for ACP input".into())
        };
    }
    {
        let mut g = state.ctx.sessions.lock();
        let s = g.get_mut(&id).ok_or_else(|| format!("no session {id}"))?;
        if !bytes.is_empty() { s.note_text_submission(); }
        crate::terminal_audit::record_input(id, &s.backend_key, &s.backend_protocol, &bytes);
        s.write_input(&bytes);
    }

    // 乐观清除 attention:任何用户输入都算"开始处理 prompt"。
    //
    // 之前只匹配 `\r`/`\n`/`\r\n`,但 Ink SelectInput 支持数字键直接选中(无需回车),
    // 那条路径走不到即时清,只能等 scan_loop(idle 阈值 200ms + scan tick 200ms = 数百毫秒)。
    // 用户感知就是"我答了但提示没消"。改成 has_prompt=true 时只要进了任意输入就清。
    // Codex 的 PermissionRequest hook 还可能先于 PTY detector 点亮 attention,所以也
    // 允许 ask_attention_active 触发清除。
    //
    // 自我修正机制:同步清 last_emitted。万一 prompt 实际没解除(比如箭头键只是移动 ❯
    // 光标),scan_loop 下一拍 detect=Some + should_emit=true → 重新点亮 ?。
    // 视觉上偶尔会看到"清掉 → 0~200ms 后又亮"的小闪烁,但比"答了不消"对用户来说友好。
    //
    // 没有 active ask/prompt 时直接跳过 emit —— 普通 shell 输入字节就走原路径,
    // 不会污染前端事件流。
    if !bytes.is_empty() {
        let was_prompt = {
            let mut g = state.ctx.prompt_states.lock();
            let st = g.entry(id).or_default();
            st.turn_finished = false;
            let prev = st.has_prompt || st.ask_attention_active;
            if prev {
                st.has_prompt = false;
                st.ask_attention_active = false;
                st.last_emitted = None;
                // suppress_until_ms 已移除:HookRelay 通过 Notification hook 提供
                // authoritative 信号,不需要抑制窗口来防闪烁。
            }
            prev
        };
        if was_prompt {
            state.ctx.bus.emit(EventEnvelope::new(
                id,
                "session.attention_cleared",
                serde_json::json!({ "reason": "user_input" }),
            ));
        }
    }
    Ok(())
}

/// Phase 11.2 / 11.3:写入按键到 **远端** session 的 PTY。
///
/// 与 [`write_input`] 的差别:
/// - async 命令(HTTP POST 必须 async)
/// - 不做 attention 清除(那基于本地 prompt_states 状态;远端的 prompt 状态在 server)
/// - 必须显式带 `endpoint_id`(不能 fallback 到 Local —— 那应该用 [`write_input`])
///
/// 顺序保证:Tauri 2 对**同一前端 tab** 的 async 命令仍然按 invoke 顺序派发到
/// 同一个 task pool,但**到达 RemoteTransport 后**多个 POST 并发出去,server 那边
/// 的接收顺序由 TCP / HTTP/2 stream 顺序决定(单 connection HTTP/2 是顺序的)。
/// reqwest 默认复用 connection,实际效果 = "顺序到达"。如果打字密度高出现乱序,
/// 11.3 阶段再加客户端 sequence 号 + server-side reorder buffer。
pub async fn write_input_remote(
    id: SessionId,
    bytes: Vec<u8>,
    endpoint_id: EndpointId,
    state: State<AppState>,
) -> Result<(), String> {
    if matches!(endpoint_id, EndpointId::Local) {
        return Err("write_input_remote with Local endpoint; use write_input instead".into());
    }
    let transport = get_transport(&state, &endpoint_id)?;
    transport
        .write_input(id, &bytes)
        .await
        .map_err(String::from)
}

pub async fn resize_session(
    id: SessionId,
    cols: u16,
    rows: u16,
    // Phase 11.2:可选 endpoint;前端不传 = Local(向后兼容,改造前行为)
    endpoint_id: Option<EndpointId>,
    state: State<AppState>,
) -> Result<(), String> {
    let endpoint_id = endpoint_id.unwrap_or(EndpointId::Local);
    let transport = get_transport(&state, &endpoint_id)?;
    // LocalTransport::resize 内部已做 MIN_COLS/MIN_ROWS 校验(与改造前一致)
    transport.resize(id, cols, rows).await.map_err(String::from)
}

pub async fn kill_session(
    id: SessionId,
    // Phase 11.2:可选 endpoint;前端不传 = Local(向后兼容)
    endpoint_id: Option<EndpointId>,
    state: State<AppState>,
) -> Result<(), String> {
    if id >= (1u64 << 40) {crate::backend_runtime::shared_command(id,"delete",serde_json::json!({})).await?;return Ok(())}
    state.protocol_ctx.acp.remove(id);
    let endpoint_id = endpoint_id.unwrap_or(EndpointId::Local);
    let transport = get_transport(&state, &endpoint_id)?;
    transport.kill(id).await.map_err(String::from)
}

/// main 窗口没了但 Kode 还在运行:把 CLI 跑在本进程里的会话按"关掉标签页"的
/// 方式结束,免得之后重开的窗口冷恢复时,在同一段会话旁边再拉起一个 CLI。
/// 远端 endpoint 和共享运行时的会话不在本进程,不在这里动。
pub async fn end_local_sessions(app: &crate::host::AppHandle) {

    let state = app.state::<AppState>();
    let Ok(transport) = get_transport(&state, &EndpointId::Local) else {
        return;
    };
    end_sessions(&state.ctx, &state.protocol_ctx.acp, transport.as_ref()).await;
}

/// 与 `kill_session` 同一语义,作用于 `ctx` 里登记的全部会话;返回结束了的 id。
pub async fn end_sessions(
    ctx: &crate::bridge::ctx::BridgeCtx,
    acp: &kode_bridge::acp::Registry,
    transport: &dyn SessionTransport,
) -> Vec<SessionId> {
    let mut ids: Vec<SessionId> = ctx.sessions.lock().keys().copied().collect();
    ids.sort_unstable();
    for id in &ids {
        acp.remove(*id);
        let _ = transport.kill(*id).await;
    }
    ids
}

pub async fn set_title(
    id: SessionId,
    title: String,
    endpoint_id: Option<EndpointId>,
    state: State<AppState>,
) -> Result<(), String> {
    use kode_bridge::messaging::native_title;
    if let Some(EndpointId::Remote { id: endpoint }) = endpoint_id {
        let transport = crate::endpoints::lookup_remote_transport(&state, &endpoint)?;
        transport.rename_session(id, &title).await?;
        return Ok(());
    }
    if id >= (1u64 << 40) {
        crate::backend_runtime::shared_command(id, "rename", serde_json::json!({"title":title})).await?;
        return Ok(());
    }
    if let Some(sid) = native_title::pin(&state.protocol_ctx, id, &title).map_err(|e| e.to_string())? {
        let mut persisted = crate::persistence::load();
        persisted.session_titles.insert(sid.clone(), title.clone());
        state.persist.request_save(persisted);
    }
    native_title::flush(&state.ctx.sessions, id).await.map_err(|e| e.to_string())?;
    Ok(())
}

pub async fn get_screen_snapshot(
    id: SessionId,
    state: State<AppState>,
) -> Result<String, String> {
    let g = state.ctx.sessions.lock();
    let s = g.get(&id).ok_or_else(|| format!("no session {id}"))?;
    // contents_formatted() 只重放可见内容 + SGR + 光标,**不重放 DEC private modes**。
    // screen_snapshot_bytes() 在其后补上鼠标上报 / bracketed-paste / application-cursor
    // 等模式的 enable 序列,否则 tab 切换重建 xterm 后这些模式会丢(鼠标移动变文本选择)。
    let bytes = s.screen_snapshot_bytes();
    drop(g);
    // 这里只做只读快照,绝不能清 pending。清理动作与实时订阅不在同一个临界区时,
    // 会把快照生成后刚到达的 ANSI/文本字节一起删掉。Terminal 首次挂载改由
    // subscribe_session_bytes 原子取走原始 pending,本命令仅保留给诊断/兼容调用。
    // UTF-8 加固:screen_snapshot_bytes 应始终返回合法 UTF-8(vt100 cell contents
    // 是纯文本),但若因 bug 产生非法字节,from_utf8_lossy 会静默替换为 U+FFFD。
    // 这里先做严格校验,失败时记录 warning 再 fallback 到 lossy 转换。
    match std::str::from_utf8(&bytes) {
        Ok(s) => Ok(s.to_string()),
        Err(e) => {
            tracing::warn!(
                id,
                offset = e.valid_up_to(),
                ?e,
                "screen_snapshot_bytes returned invalid UTF-8, falling back to lossy"
            );
            Ok(String::from_utf8_lossy(&bytes).into_owned())
        }
    }
}

#[allow(dead_code)]
fn _ensure_traits() {
    fn assert<T: Serialize + for<'de> Deserialize<'de>>() {}
    assert::<SessionId>();
}

// ============ 持久化 / 多窗口 ============

#[derive(Debug, Serialize, Deserialize)]
pub struct PersistedTabDto {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dsh_session_id: Option<String>,
    #[serde(default)]
    pub transport_kind: Option<String>,
    pub backend_key: String,
    pub title: String,
    #[serde(default)]
    pub title_pinned: bool,
    pub cwd: String,
    #[serde(default)]
    pub workspace_title: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<String>,
    /// **Phase 11.2** Local 不写字段(向后兼容);Remote 写入。
    #[serde(default)]
    pub endpoint_id: Option<EndpointId>,
    /// 用户选定的 gallery avatar id。前端 schedulePersist 写入,restore 时读回。
    #[serde(default)]
    pub avatar_id: Option<String>,
}

fn dedupe_persisted_tabs(tabs: Vec<PersistedTabDto>) -> Vec<PersistedTabDto> {
    let mut seen: HashSet<(String, Option<String>, String)> = HashSet::new();
    tabs.into_iter()
        .filter(|t| {
            let Some(session_id) = t.session_id.as_deref().filter(|s| !s.is_empty()) else {
                return true;
            };
            let endpoint_key = match &t.endpoint_id {
                Some(endpoint_id) => format!("{endpoint_id:?}"),
                None => "local".to_string(),
            };
            seen.insert((
                t.backend_key.clone(),
                Some(session_id.to_string()),
                endpoint_key,
            ))
        })
        .collect()
}

pub async fn get_persisted_tabs() -> Vec<PersistedTabDto> {
    let mut s = crate::persistence::load();
    crate::workbench_state::load_tabs(&mut s).await;
    dedupe_persisted_tabs(
        s.tabs
            .into_iter()
            .map(|t| PersistedTabDto {
                dsh_session_id: t.dsh_session_id,
                transport_kind: t.transport_kind,
                backend_key: t.backend_key,
                title: t.title,
                title_pinned: t.title_pinned,
                cwd: t.cwd,
                workspace_title: t.workspace_title,
                session_id: t.session_id,
                model: t.model,
                permission_mode: t.permission_mode,
                endpoint_id: t.endpoint_id,
                avatar_id: t.avatar_id,
            })
            .collect(),
    )
}

pub fn save_tabs(tabs: Vec<PersistedTabDto>, state: State<AppState>) -> Result<(), String> {
    // While quitting, tabs vanish because their CLIs end with Kode, not because
    // the user closed them; keep the list as it was.
    if state.persist.is_quitting() {
        return Ok(());
    }
    let bindings: Vec<_> = {
        let sessions = state.ctx.sessions.lock();
        tabs.iter().filter(|tab| !matches!(tab.endpoint_id,Some(EndpointId::Remote{..}))).filter_map(|tab| {
            let thread=tab.session_id.as_deref()?;
            let session=sessions.values().find(|session|session.backend_key==tab.backend_key && session.session_id.as_deref()==Some(thread))?;
            Some(serde_json::json!({"action":"bind","key":tab.backend_key,"thread_id":thread,"config":session.launch_config,"cwd":tab.cwd,"title":tab.title,"model":tab.model}))
        }).collect()
    };
    crate::runtime::spawn(async move {
        if let Err(error) = crate::shared_agents::bind_native(bindings).await {
            tracing::warn!(%error,"shared native session binding failed");
        }
    });
    let mut persisted = crate::persistence::load();
    persisted.version = 1;
    persisted.tabs = dedupe_persisted_tabs(tabs)
        .into_iter()
        .map(|t| crate::persistence::PersistedTab {
            dsh_session_id: t.dsh_session_id,
            transport_kind: t.transport_kind,
            backend_key: t.backend_key,
            title: t.title,
            title_pinned: t.title_pinned,
            cwd: t.cwd,
            workspace_title: t.workspace_title,
            session_id: t.session_id,
            model: t.model,
            permission_mode: t.permission_mode,
            endpoint_id: t.endpoint_id,
            avatar_id: t.avatar_id,
        })
        .collect();
    state.persist.request_save(persisted);
    Ok(())
}

pub async fn acp_session_action(
    id: SessionId,
    action: String,
    payload: serde_json::Value,
    state: State<AppState>,
) -> Result<serde_json::Value, String> {
    if id >= (1u64 << 40) {
        if action=="history" {return Ok(crate::backend_runtime::call(&format!("/runtime/history?id={id}"),None).await?["events"].clone());}
        let kind=if action=="respond" {"answer"}else{action.as_str()};
        return crate::backend_runtime::shared_command(id,kind,payload).await;
    }
    let client = state
        .protocol_ctx
        .acp
        .get(id)
        .ok_or("ACP session unavailable")?;
    match action.as_str() {
        "history" => Ok(
            serde_json::to_value(state.protocol_ctx.bus.history_for(id, 0, 2000, None))
                .map_err(|e| e.to_string())?,
        ),
        "input" => {
            client.prompt(payload["text"].as_str().ok_or("Text required")?.into())?;
            Ok(serde_json::Value::Null)
        }
        "respond" => {
            client
                .respond(
                    payload["request_id"]
                        .as_str()
                        .ok_or("Request id required")?,
                    payload["response"].clone(),
                )
                .await?;
            Ok(serde_json::Value::Null)
        }
        "interrupt" => {
            client.cancel()?;
            Ok(serde_json::Value::Null)
        }
        _ => Err("Unknown ACP session action".into()),
    }
}

// ============ Theme(全局 UI 主题持久化)============

/// 读 state.json 的 theme;空/None 时返回 "system"(走 prefers-color-scheme)。
pub fn get_theme() -> String {
    crate::persistence::load()
        .theme
        .unwrap_or_else(|| "system".into())
}

// ============ Session view(TUI / dsh 视图模式持久化)============

/// 读 state.json 的会话视图模式;空/None 时返回 "tui"。
pub fn get_session_view() -> String {
    crate::persistence::load()
        .session_view
        .unwrap_or_else(|| "tui".into())
}

/// Keep get_session_view compatible with shells that only accept tui/view.
pub fn get_startup_mode() -> &'static str {
    crate::persistence::load().startup_mode()
}

/// 写 state.json 的会话视图模式。仅接受 "tui" / "view"。
/// 同步落盘:切到 dsh 后马上退出,下次启动也要回到 dsh。
pub fn set_session_view(mode: String, state: State<AppState>) -> Result<(), String> {
    if !matches!(mode.as_str(), "tui" | "view") {
        return Err(format!("invalid session view: {mode} (expected tui/view)"));
    }
    state
        .persist
        .update_now(|s| s.session_view = Some(mode.clone()))
        .map_err(|e| format!("persist failed: {e}"))
}

// ============ Locale(全局 UI 语言持久化)============

pub fn validate_locale_mode(locale: &str) -> Result<(), String> {
    if !matches!(locale, "system" | "en" | "zh-CN") {
        return Err(format!(
            "invalid locale: {locale} (expected system/en/zh-CN)"
        ));
    }
    Ok(())
}

/// 读 state.json 的 locale;空/None 时返回 "system"(走 navigator.language)。
pub fn get_locale() -> String {
    crate::persistence::load()
        .locale
        .unwrap_or_else(|| "system".into())
}

/// 写 state.json 的 locale。仅接受 "system" / "en" / "zh-CN"。
pub fn set_locale(
    app: crate::host::AppHandle,
    locale: String,
    state: State<AppState>,
) -> Result<(), String> {
    validate_locale_mode(&locale)?;
    let mut s = crate::persistence::load();
    s.version = 1;
    s.locale = Some(locale.clone());
    state.persist.request_save(s);

    let _ = app.emit("locale-changed", locale);
    Ok(())
}

/// 写 state.json 的 theme。仅接受 "light" / "dark" / "system",其它值拒绝。
/// 走 PersistWriter 的 debounce(500ms),避免每次点击都同步 IO。
pub fn set_theme(
    app: crate::host::AppHandle,
    theme: String,
    state: State<AppState>,
) -> Result<(), String> {
    if !matches!(theme.as_str(), "light" | "dark" | "system") {
        return Err(format!(
            "invalid theme: {theme} (expected light/dark/system)"
        ));
    }
    let mut s = crate::persistence::load();
    s.version = 1;
    s.theme = Some(theme.clone());
    state.persist.request_save(s);

    // 让系统级 model monitor 等同源 Tauri 伴随窗口即时跟随主窗口切换。
    // 主窗口本身已经乐观更新本地状态，收到这个广播也无需额外处理。

    let _ = app.emit("theme-changed", theme.clone());


    Ok(())
}

// ============ Memory browse filter 持久化(M4.3)============

/// 读 state.json 的 memory_browse_state。前端 BrowseFilterState 的镜像 —
/// 用户上次离开 Browse 面板时的 scope / kinds / include_deprecated。
pub fn memory_browse_state_get(
    state: State<AppState>,
) -> Result<Option<crate::persistence::MemoryBrowseState>, String> {
    let _ = state; // 不需要 AppState 字段,但保留参数以符合 Tauri 命令签名习惯
    Ok(crate::persistence::load().memory_browse_state)
}

/// 写 state.json 的 memory_browse_state。debounce 500ms。
pub fn memory_browse_state_set(
    next: crate::persistence::MemoryBrowseState,
    state: State<AppState>,
) -> Result<(), String> {
    let mut s = crate::persistence::load();
    s.version = 1;
    s.memory_browse_state = Some(next);
    state.persist.request_save(s);
    Ok(())
}

// ============ Pairing(Phase 9.1.2-final)============

/// 给 Flutter 配对屏的载荷:host + port + token + 完整 URI。
///
/// 行为:
/// - host 默认是 "127.0.0.1"。如果用户跨设备配对(同 LAN / Tailscale),
///   桌面 GUI 这边没法知道"对方眼里的 host";前端弹层提示用户改成
///   实际可达地址(LAN IP / Tailscale 主机名),即时重算 QR 内容。
/// - port:bridge 实际监听端口,从 listen_addr 读;桥未起来 → bridge_disabled = true
/// - token:state.json 持久化的 32-hex bearer
/// - uri:`kode://pair?host=…&port=…&token=…`,Flutter 端扫描后直接解析
#[derive(Debug, Serialize)]
pub struct PairingPayload {
    pub host: String,
    pub port: u16,
    pub token: String,
    pub uri: String,
    pub bridge_disabled: bool,
}

pub fn get_pairing_payload(state: State<AppState>) -> PairingPayload {
    let token = state.ctx.token.as_ref().clone();
    let addr_opt = *state.ctx.listen_addr.lock();

    match addr_opt {
        Some(addr) => {
            // Loopback listeners must advertise a loopback host. LAN discovery
            // remains opt-in through KODE_BRIDGE_BIND=0.0.0.0.
            let host = if addr.ip().is_loopback() {
                addr.ip().to_string()
            } else {
                detect_lan_ip()
            };
            let port = addr.port();
            let uri = format!("kode://pair?host={host}&port={port}&token={token}");
            PairingPayload {
                host,
                port,
                token,
                uri,
                bridge_disabled: false,
            }
        }
        None => PairingPayload {
            host: String::new(),
            port: 0,
            token,
            uri: String::new(),
            bridge_disabled: true,
        },
    }
}

// ============ Paths(GUI 启动 banner)============
//
// 行为约定(用户已确认):
//   - 切换 session_cwd → 立即生效,只影响后续新 tab,不重启已有 tab
//   - 切换 config_path → 持久化 + 立刻把新 toml 里的 backends 反映到 ctx.config 里(尽量),
//     但若用户已开 tab 不会回放;backends 列表对前端的影响在下次 listBackends 调用时显现
//
// 注意:`config` 字段在 BridgeCtx 是不可变的(`Config`,非 `Mutex`),
// 真正切换 config 文件**需要重启** GUI 才能让 backends 列表干净更新。
// 这里的 set_config_path 只做持久化 + 返回新 path 的解析结果(让前端可以提示重启)。

#[derive(Debug, Serialize)]
pub struct PathsConfig {
    /// 当前生效的 session 工作目录(给新 tab 用)
    pub session_cwd: String,
    /// 是否是用户显式设置的(true)还是默认回退的(false)
    pub session_cwd_overridden: bool,
    /// 当前 config.toml 路径
    pub config_path: String,
    /// 是否是用户显式设置的(true)还是 dirs::config_dir 默认(false)
    pub config_path_overridden: bool,
    /// config.toml 是否实际存在
    pub config_exists: bool,
}

pub fn get_paths_config(state: State<AppState>) -> PathsConfig {
    let cwd_override = state.ctx.session_cwd_override.lock().clone();
    let cfg_override = state.ctx.config_path.lock().clone();

    let session_cwd_overridden = cwd_override.is_some();
    let session_cwd = cwd_override
        .unwrap_or_else(|| resolve_session_cwd(None, &state))
        .to_string_lossy()
        .into_owned();

    let config_path_overridden = cfg_override.is_some();
    let config_path = cfg_override
        .or_else(kode_core::config::Config::path)
        .unwrap_or_else(|| std::path::PathBuf::from("~/.config/kode/config.toml"))
        .to_string_lossy()
        .into_owned();

    let config_exists = std::path::Path::new(&config_path).is_file();

    PathsConfig {
        session_cwd,
        session_cwd_overridden,
        config_path,
        config_path_overridden,
        config_exists,
    }
}

/// 设置 session cwd override。空字符串 = 清除 override 走默认。
/// 路径不存在 → 返回错误,前端弹错。
pub fn set_session_cwd(path: String, state: State<AppState>) -> Result<PathsConfig, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        *state.ctx.session_cwd_override.lock() = None;
    } else {
        let p = std::path::PathBuf::from(trimmed);
        if !p.is_dir() {
            return Err(format!("not a directory: {trimmed}"));
        }
        *state.ctx.session_cwd_override.lock() = Some(p);
    }
    persist_paths(&state);
    Ok(get_paths_config(state))
}

/// 设置 config.toml 路径 override。空字符串 = 清除 override 走默认路径。
/// 文件不存在不报错 — 用户可能是要切到一个还没建的路径,GUI 重启后会用 default 兜底。
/// 切换需要**重启 GUI** 才能让 backends 列表生效;前端应提示用户。
pub fn set_config_path(path: String, state: State<AppState>) -> Result<PathsConfig, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        *state.ctx.config_path.lock() = None;
    } else {
        let p = std::path::PathBuf::from(trimmed);
        // 允许文件不存在,但若是目录则拒绝(避免用户误选目录)
        if p.is_dir() {
            return Err(format!("expected a file, got a directory: {trimmed}"));
        }
        *state.ctx.config_path.lock() = Some(p);
    }
    persist_paths(&state);
    Ok(get_paths_config(state))
}

/// 返回 $HOME 路径(给前端做 ~ 缩写显示)。失败返回空串,前端按 fallback 处理。
pub fn get_home_dir() -> String {
    dirs::home_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// 读取某 bucket 的 cwd 历史(top 5)。
///
/// `bucket`:`"local"` = 本地;其它字符串 = 远端 endpoint_id。
pub async fn cwd_history_get(bucket: String) -> Result<Vec<String>, String> {
    crate::workbench_state::workspace_paths(&bucket)
        .await
        .map_err(|error| format!("Kode workspace catalog unavailable: {error}"))
}

/// 把一个 cwd 推进某 bucket 的历史(top 5,去重),立即落盘。
///
/// `bucket`:`"local"` = 本地;其它字符串 = 远端 endpoint_id。
/// 空 cwd 会被忽略(不记录、不报错)。
pub async fn cwd_history_push(bucket: String, cwd: String) -> Result<(), String> {
    crate::workbench_state::ensure_workspace(&bucket, &cwd)
        .await
        .map(|_| ())
        .map_err(|error| format!("Kode workspace registration failed: {error}"))
}

/// 读系统剪贴板文本(在 Rust 侧调用,绕过 WKWebView 的剪贴板权限弹窗)。
/// 返回空字符串表示剪贴板为空或不含文本内容。
pub fn read_clipboard() -> String {
    arboard::Clipboard::new()
        .ok()
        .and_then(|mut cb| cb.get_text().ok())
        .unwrap_or_default()
}

/// 列出某个工作目录下指定 backend 的所有历史 session。
///
/// 扫描 `~/.codebuddy/projects/<slug>/`、`~/.claude/projects/<slug>/`
/// 或 `~/.codex/sessions/**` 目录,
/// 读取每个 `.jsonl` 文件,提取 session_id / title / model / 当前 tokens / mtime。
///
/// 返回按 mtime 降序排列的 session 列表,供前端"恢复历史 session"面板使用。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionSummary {
    /// session uuid(文件名去 .jsonl 后缀)
    pub session_id: String,
    /// 从 jsonl aiTitle 行提取的标题(可能为空)
    pub title: Option<String>,
    /// 最后使用的 model(从 providerData.requestModelId/model 提取)
    pub model: Option<String>,
    /// 当前 total tokens(取最新 usage,不跨轮次累加)
    pub total_tokens: Option<u64>,
    /// 文件最后修改时间(UNIX epoch 秒)
    pub last_modified_secs: u64,
}

/// 一页历史 session。`has_more` 为 true 时前端显示 "More" 继续加载。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionPage {
    pub sessions: Vec<SessionSummary>,
    pub has_more: bool,
}

async fn run_session_history_task<T, F>(task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    crate::runtime::spawn_blocking(task)
        .await
        .map_err(|error| format!("session history task failed: {error}"))
}

/// 新建 tab 时列出 cwd 下的历史 session,按最近修改倒序分页。
/// 只解析当前页的 transcript:目录里 session 很多时首屏也只读 `limit` 个文件。
pub async fn list_sessions_for_cwd(
    backend_key: String,
    cwd: String,
    state: State<AppState>,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<SessionPage, String> {
    let cwd_path = std::path::Path::new(&cwd);
    if !cwd_path.is_absolute() {
        return Err("cwd must be an absolute path".into());
    }

    let backends = crate::shared_agents::refresh(&state).await?.backends;
    let protocol = backends
        .get(&backend_key)
        .map(|config| config.protocol_key(&backend_key))
        .unwrap_or(&backend_key)
        .to_string();
    let cwd = cwd_path.to_path_buf();
    let offset = offset.unwrap_or(0);
    let limit = limit.unwrap_or(usize::MAX);

    // Codex/tcodex history discovery recursively scans every rollout under the
    // backend's sessions root before it can filter by cwd. Keep that filesystem
    // walk and the selected transcript parsing off the async runtime so a large
    // history cannot delay a concurrent "New session" command.
    run_session_history_task(move || {
        let Some(profile) = kode_core::session::backend::profile_for_key(&protocol) else {
            return SessionPage {
                sessions: Vec::new(),
                has_more: false,
            };
        };
        let pinned_titles = crate::persistence::load().session_titles;
        let (page, has_more) = profile.list_sessions_page(&cwd, offset, limit);
        let mut sessions: Vec<SessionSummary> = page
            .into_iter()
            .map(|s| SessionSummary {
                session_id: s.session_id.clone(),
                title: if s.native_title { s.title } else { session_title_with_override(&s.session_id, s.title, &pinned_titles) },
                model: s.model,
                total_tokens: s.total_tokens,
                last_modified_secs: s.last_modified_secs,
            })
            .collect();

        dedupe_session_summaries(&mut sessions);
        SessionPage { sessions, has_more }
    })
    .await
}

/// 按最新修改时间保留每个逻辑 session 的一个 rollout。
///
/// Codex 的 `resume` 会创建新的 rollout 文件，但其 session_meta 仍可能指向
/// 同一个逻辑 session_id。这里必须去重，确保前端的
/// `{#each sessions as s (s.session_id)}` 不会收到重复 key。
fn dedupe_session_summaries(sessions: &mut Vec<SessionSummary>) {
    sessions.sort_by(|a, b| b.last_modified_secs.cmp(&a.last_modified_secs));
    let mut seen = HashSet::new();
    sessions.retain(|session| seen.insert(session.session_id.clone()));
}

fn session_title_with_override(
    session_id: &str,
    jsonl_title: Option<String>,
    pinned_titles: &HashMap<String, String>,
) -> Option<String> {
    pinned_titles.get(session_id).cloned().or(jsonl_title)
}

/// 从 jsonl / meta.json 读取 title / 最新 model / 当前 tokens。
pub fn extract_session_meta(
    path: &std::path::Path,
) -> (Option<String>, Option<String>, Option<u64>) {
    let snap = kode_core::session::backend::transcript_snapshot(path);
    (snap.title, snap.model, snap.total_tokens)
}

/// 把当前 paths override 同步到磁盘上的 state.json(merge 进现有 PersistedState)。
fn persist_paths(state: &AppState) {
    let mut s = crate::persistence::load();
    s.version = 1;
    s.session_cwd = state
        .ctx
        .session_cwd_override
        .lock()
        .clone()
        .map(|p| p.to_string_lossy().into_owned());
    s.config_path = state
        .ctx
        .config_path
        .lock()
        .clone()
        .map(|p| p.to_string_lossy().into_owned());
    state.persist.request_save(s);
}

#[cfg(test)]
mod session_transport_tests {
    use super::uses_structured_transport;
    use kode_core::{config::Config, EndpointId};

    fn acp(key: &str) -> Option<kode_core::config::AcpSpec> {
        Config::default().backend(key).and_then(|b| b.acp.clone())
    }

    #[test]
    fn new_codebuddy_tabs_default_to_pty() {
        let spec = acp("codebuddy");
        assert!(!uses_structured_transport(
            &EndpointId::Local,
            spec.as_ref(),
            None
        ));
        assert!(!uses_structured_transport(
            &EndpointId::Local,
            spec.as_ref(),
            Some("pty")
        ));
    }

    #[test]
    fn codebuddy_acp_remains_explicitly_available() {
        assert!(uses_structured_transport(
            &EndpointId::Local,
            acp("codebuddy").as_ref(),
            Some("acp")
        ));
        assert!(!uses_structured_transport(
            &EndpointId::Local,
            acp("codex").as_ref(),
            Some("acp")
        ));
    }

    #[test]
    fn opencode_tabs_default_to_tui_and_allow_explicit_acp() {
        let spec = acp("opencode");
        assert!(!uses_structured_transport(
            &EndpointId::Local,
            spec.as_ref(),
            None
        ));
        assert!(uses_structured_transport(
            &EndpointId::Local,
            spec.as_ref(),
            Some("acp")
        ));
    }
}

#[cfg(test)]
mod avatar_generation_tests {
    use std::path::PathBuf;

    use super::{avatar_library_from, avatar_skill_path, avatar_splitter_path, build_avatar_generation_prompt};

    #[test]
    fn notification_resolves_only_the_requested_still_with_user_precedence() {
        let root = tempfile::tempdir().unwrap();
        let bundled = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../deploy/resources/avatars");
        let resolve = |id| super::notification_avatar_from(id, Some(root.path()), Some(&bundled));
        let catalog = root.path().join(".dsh-gallery.json");
        std::fs::write(&catalog, r#"{"renamed":{"gallery/old":"gallery/older","gallery/older":"gallery/GPT娘"}}"#).unwrap();
        let url = resolve("gallery/old").unwrap();
        assert!(url.starts_with("data:image/webp;base64,UklGR"));
        assert_eq!(Some(url), resolve("gallery/GPT娘"));
        let dir = root.path().join("gallery/GPT娘");
        std::fs::create_dir_all(dir.join("idle/01")).unwrap();
        std::fs::write(dir.join("frame-01.svg"), b"<svg/>").unwrap();
        std::fs::write(dir.join("idle/01/frame-01.png"), b"png").unwrap();
        std::fs::write(dir.join("idle/01/frame-02.png"), b"other").unwrap();
        assert_eq!(resolve("gallery/old").as_deref(), Some("data:image/png;base64,cG5n"));
        std::fs::write(&catalog, r#"{"hidden":["gallery/GPT娘"]}"#).unwrap();
        assert_eq!(resolve("gallery/GPT娘"), None);
    }

    #[test]
    fn notification_rejects_invalid_paths_alias_cycles_and_oversized_frames() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("gallery/kit/idle");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(root.path().join("frame-01.png"), b"outside").unwrap();
        std::fs::write(root.path().join(".dsh-gallery.json"),
            r#"{"renamed":{"gallery/a":"gallery/b","gallery/b":"gallery/a","gallery/bad":"gallery/.."}}"#).unwrap();
        std::fs::File::create(dir.join("frame-01.png")).unwrap().set_len(4 * super::MIB).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.path().join("frame-01.png"), dir.join("frame-01.webp")).unwrap();
        for id in ["", "kit", "gallery/..", "gallery/kit/idle", "gallery/bad", "gallery/a", "gallery/kit", "gallery/unknown"] {
            assert_eq!(super::notification_avatar_from(id, Some(root.path()), None), None, "{id}");
        }
    }

    #[test]
    fn library_keeps_picker_stills_when_artwork_exceeds_budget() {
        let root = tempfile::tempdir().unwrap();
        for i in 0..10 {
            let dir = root.path().join(format!("gallery/bot{i}"));
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("frame-01.png"), b"png").unwrap();
            std::fs::File::create(dir.join("background.png")).unwrap()
                .set_len(if i == 0 { 16 * super::MIB } else { super::MIB }).unwrap();
        }
        let gallery = avatar_library_from(Some(root.path()), None).gallery;
        assert_eq!(gallery.len(), 10);
        assert!(gallery[0].background.is_none());
        assert_eq!(gallery.iter().filter(|set| set.background.is_some()).count(), 8);
    }

    #[test]
    fn bundled_gallery_is_complete_small_and_overridden_per_state() {
        let root = tempfile::tempdir().unwrap();
        let bundled = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../deploy/resources/avatars");
        let load = || avatar_library_from(Some(root.path()), Some(&bundled));
        let library = load();
        assert!(serde_json::to_vec(&library).unwrap().len() < 8 * 1024 * 1024);
        assert_eq!(library.gallery.len(), 12);
        for sets in [&library.gallery, &library.running, &library.awaiting, &library.idle, &library.error] {
            assert_eq!(sets.len(), 12);
            for name in super::MODEL_ARTWORK
                .iter()
                .map(|(_, name)| *name)
                .chain(super::BUNDLED_ARTWORK.iter().copied())
            {
                let set = sets.iter().find(|s| s.name == format!("gallery/{name}")).unwrap();
                assert_eq!(set.frames.len(), 4);
                assert!(set.frames.iter().all(|f| f.starts_with("data:image/webp;base64,UklGR")));
            }
        }
        assert!(library.gallery.iter().all(|s| s.background.as_deref().unwrap().starts_with("data:image/webp;")));
        assert!(!root.path().join("gallery").exists());

        let dir = root.path().join("gallery/GPT娘");
        for variant in ["running/01", "running/02"] {
            std::fs::create_dir_all(dir.join(variant)).unwrap();
            for i in 1..=4 {
                std::fs::write(dir.join(format!("{variant}/frame-0{i}.png")), b"png").unwrap();
            }
        }
        std::fs::write(dir.join("frame-01.svg"), b"<svg/>").unwrap();
        std::fs::write(dir.join("background.jpg"), b"poster").unwrap();
        let library = load();
        assert_eq!(library.gallery.len(), 12);
        let gpt = library.gallery.iter().find(|s| s.name == "gallery/GPT娘").unwrap();
        assert!(gpt.frames[0].starts_with("data:image/svg+xml;"));
        assert!(gpt.background.as_deref().unwrap().starts_with("data:image/jpeg;"));
        assert!(!library.idle.iter().any(|s| s.name == gpt.name));
        let running: Vec<_> = library.running.iter().filter(|s| s.name == gpt.name).collect();
        assert_eq!(running.len(), 2);
        assert!(running.iter().all(|s| s.frames[0].starts_with("data:image/png;")));
        assert!(library.awaiting.iter().any(|s| s.name == gpt.name));
        std::fs::write(root.path().join(".dsh-gallery.json"), r#"{"hidden":["gallery/GPT娘"]}"#).unwrap();
        assert_eq!(load().gallery.len(), 11);
    }

    #[test]
    fn gallery_preview_accepts_a_single_idle_svg() {
        let root = tempfile::tempdir().unwrap();
        let gallery = root.path().join("gallery/kit");
        let idle = gallery.join("idle");
        std::fs::create_dir_all(&idle).unwrap();
        std::fs::write(gallery.join("frame-01.png"), b"alternate preview").unwrap();
        std::fs::write(idle.join("frame-01.svg"), b"<svg/>").unwrap();

        let sets = avatar_library_from(Some(root.path()), None).gallery;
        assert_eq!(sets[0].name, "gallery/kit");
        assert_eq!(sets[0].frames.len(), 1);
        assert!(sets[0].frames[0].starts_with("data:image/svg+xml;base64,"));
    }

    #[test]
    fn bundled_avatar_skill_is_available_in_development() {
        let skill_path = avatar_skill_path().expect("bundled avatar skill should exist");

        assert!(skill_path.is_file());
        assert!(skill_path.ends_with("kode-generate-avatar/SKILL.md"));
        assert!(avatar_splitter_path(&skill_path).is_file());
    }

    #[test]
    fn avatar_prompt_is_single_line_and_contains_required_context() {
        let result = build_avatar_generation_prompt(
            PathBuf::from("/tmp/kode skill/SKILL.md"),
            PathBuf::from("/tmp/kode avatars/gallery"),
            "zh-CN",
        );

        assert!(!result.prompt.contains('\n'));
        assert!(result.prompt.contains("$kode-generate-avatar"));
        assert!(result.prompt.contains("/tmp/kode skill/SKILL.md"));
        assert!(result
            .prompt
            .contains("/tmp/kode skill/scripts/split_avatar_sheets.py"));
        assert!(result.prompt.contains("/tmp/kode avatars/gallery"));
        assert!(result.prompt.contains("/tmp/kode avatars/gallery/all.png"));
        assert!(result.prompt.contains("人物名称"));
        assert_eq!(result.locale, "zh-CN");
        assert!(result.prompt.contains("reference-free"));
        assert!(result.prompt.contains("2x2 quad"));
        for state in ["running", "idle", "awaiting", "error"] {
            assert!(result.prompt.contains(state));
        }
    }

    #[test]
    fn avatar_prompt_uses_english_when_requested() {
        let result = build_avatar_generation_prompt(
            PathBuf::from("/tmp/skill/SKILL.md"),
            PathBuf::from("/tmp/gallery"),
            "en",
        );

        assert!(result
            .prompt
            .contains("character name or a character image/reference"));
        assert!(!result.prompt.contains("请调用"));
        assert_eq!(result.locale, "en");
    }
}

#[cfg(test)]
mod specops_bridge_tests {
    use std::net::{Ipv4Addr, SocketAddr};
    use std::sync::Arc;
    use std::time::Duration;

    use parking_lot::Mutex;

    use super::{
        dedupe_session_summaries, extract_session_meta, run_session_history_task,
        wait_for_bridge_addr, SessionSummary,
    };

    #[tokio::test(flavor = "current_thread")]
    async fn session_history_task_does_not_block_the_async_runtime() {
        let history = run_session_history_task(|| {
            std::thread::sleep(Duration::from_millis(100));
            7
        });
        tokio::pin!(history);

        tokio::select! {
            result = &mut history => panic!("history finished before the runtime timer: {result:?}"),
            _ = tokio::time::sleep(Duration::from_millis(10)) => {}
        }

        assert_eq!(history.await.unwrap(), 7);
    }

    #[test]
    fn extract_session_meta_uses_latest_codebuddy_usage_tokens() {
        let path = std::env::temp_dir().join(format!(
            "kode-gui-session-meta-{}.jsonl",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::write(
            &path,
            concat!(
                r#"{"type":"ai-title","aiTitle":"Token test"}"#,
                "\n",
                r#"{"type":"message","role":"assistant","providerData":{"requestModelId":"Claude-Opus-4.8","usage":{"totalTokens":100,"inputTokens":80,"outputTokens":20}}}"#,
                "\n",
                r#"{"type":"message","role":"assistant","providerData":{"requestModelId":"Claude-Opus-4.8","usage":{"totalTokens":250,"inputTokens":200,"outputTokens":50}}}"#,
                "\n",
            ),
        )
        .unwrap();

        let (title, model, total_tokens) = extract_session_meta(&path);

        let _ = std::fs::remove_file(&path);

        assert_eq!(title.as_deref(), Some("Token test"));
        assert_eq!(model.as_deref(), Some("Claude-Opus-4.8"));
        assert_eq!(total_tokens, Some(250));
    }

    #[test]
    fn extract_session_meta_skips_codex_startup_context_title() {
        let path = std::env::temp_dir().join(format!(
            "kode-gui-codex-session-meta-{}.jsonl",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::write(
            &path,
            concat!(
                r##"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions for /tmp/p\n\n<INSTRUCTIONS>...</INSTRUCTIONS>"}]}}"##,
                "\n",
                r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"真实 Codex 用户问题"}]}}"#,
                "\n",
                r#"{"type":"turn_context","payload":{"model":"gpt-5.5","cwd":"/tmp/p"}}"#,
                "\n",
                r#"{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":9999999},"last_token_usage":{"total_tokens":123}}}}"#,
                "\n",
            ),
        )
        .unwrap();

        let (title, model, total_tokens) = extract_session_meta(&path);

        let _ = std::fs::remove_file(&path);

        assert_eq!(title.as_deref(), Some("真实 Codex 用户问题"));
        assert_eq!(model.as_deref(), Some("gpt-5.5"));
        assert_eq!(total_tokens, Some(123));
    }

    #[test]
    fn session_history_keeps_only_the_latest_rollout_for_each_session_id() {
        let mut sessions = vec![
            SessionSummary {
                session_id: "same-session".into(),
                title: Some("older rollout".into()),
                model: None,
                total_tokens: None,
                last_modified_secs: 10,
            },
            SessionSummary {
                session_id: "other-session".into(),
                title: None,
                model: None,
                total_tokens: None,
                last_modified_secs: 15,
            },
            SessionSummary {
                session_id: "same-session".into(),
                title: Some("newer rollout".into()),
                model: None,
                total_tokens: None,
                last_modified_secs: 20,
            },
        ];

        dedupe_session_summaries(&mut sessions);

        assert_eq!(sessions.len(), 2);
        assert_eq!(sessions[0].session_id, "same-session");
        assert_eq!(sessions[0].title.as_deref(), Some("newer rollout"));
        assert_eq!(sessions[1].session_id, "other-session");
    }

    #[tokio::test]
    async fn waits_for_bridge_to_publish_its_address() {
        let listen_addr = Arc::new(Mutex::new(None));
        let published = Arc::clone(&listen_addr);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            *published.lock() = Some(SocketAddr::new(Ipv4Addr::LOCALHOST.into(), 12345));
        });

        let address = wait_for_bridge_addr(listen_addr).await.unwrap();

        assert_eq!(address.port(), 12345);
    }
}
