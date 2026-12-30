//! Shared desktop gallery locations. Only the user root is writable.
use std::path::PathBuf;

/// Default partner display name for Personal Assistant (PA), and legacy default for one-time migration.
pub const DEFAULT_PA_NAME: &str = "Kira";
pub const LEGACY_DEFAULT_PA_NAME: &str = "PA";

/// Default avatar gallery id for Personal Assistant (PA).
pub const DEFAULT_PA_AVATAR: &str = "gallery/Kode娘";

/// Bundled non-model artwork (never added to LLM model-family seed rules).
pub const BUNDLED_ARTWORK: [&str; 1] = ["Kode娘"];

// Keep in sync with DSH's session-appearance.js.
pub const MODEL_ARTWORK: [(&str, &str); 11] = [
    ("claude", "Claude娘"),
    ("gpt", "GPT娘"),
    ("deepseek", "DeepSeek娘"),
    ("gemini", "Gemini娘"),
    ("glm", "GLM娘"),
    ("grok", "Grok娘"),
    ("kimi", "Kimi娘"),
    ("minimax", "MiniMax娘"),
    ("qwen", "Qwen娘"),
    ("hunyuan", "混元娘"),
    ("doubao", "豆包娘"),
];

pub fn model_gallery_id(id: &str) -> bool {
    id.strip_prefix("gallery/")
        .is_some_and(|name| MODEL_ARTWORK.iter().any(|&(_, model)| name == model))
}

pub fn bundled_gallery_id(id: &str) -> bool {
    model_gallery_id(id)
        || id
            .strip_prefix("gallery/")
            .is_some_and(|name| BUNDLED_ARTWORK.contains(&name))
}

fn override_dir(key: &str) -> Option<PathBuf> {
    let raw = std::env::var(key).ok()?;
    let path = raw.trim();
    if let Some(rest) = path.strip_prefix("~/") {
        return Some(dirs::home_dir()?.join(rest));
    }
    (!path.is_empty()).then(|| PathBuf::from(path))
}

pub fn avatar_root_dir() -> Option<PathBuf> {
    override_dir("KODE_AVATAR_DIR").or_else(|| Some(dirs::config_dir()?.join("kode/avatars")))
}

pub fn bundled_avatar_dir() -> Option<PathBuf> {
    if let Some(root) = override_dir("KODE_BUNDLED_AVATAR_DIR") {
        return Some(root);
    }
    let mut candidates = Vec::new();
    if let Some(resources) = std::env::var_os("KODE_ENGINE_RESOURCES") {
        candidates.push(PathBuf::from(resources).join("resources/avatars"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            // Electron ships bin/kode and resources/ as siblings on both platforms.
            candidates.push(dir.join("../resources/avatars"));
            candidates.push(dir.join("../Resources/resources/avatars"));
            candidates.push(dir.join("resources/avatars"));
        }
    }
    candidates
        .push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../deploy/resources/avatars"));
    candidates
        .into_iter()
        .find(|root| root.join("gallery").is_dir())
}
