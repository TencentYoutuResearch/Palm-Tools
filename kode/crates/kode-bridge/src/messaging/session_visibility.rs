//! Archive visibility and mobile/remote session projection.
use crate::avatar_assets::{avatar_root_dir, bundled_avatar_dir, model_gallery_id, MODEL_ARTWORK};
use crate::messaging::bots::Roster;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::UNIX_EPOCH,
};

/// Apply the shared workspace archive index without deleting runtime records.
/// GUI adapters also use this against older running backends during upgrades.
pub fn filter_visible_runtime_sessions(result: &mut Value, workspaces: &Value) {
    let archived: HashSet<_> = workspaces
        .pointer("/value/global/archivedSessionIds")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    filter_archived(result, &archived);
}

pub(super) fn filter_archived(result: &mut Value, archived: &HashSet<String>) {
    if let Some(rows) = result["sessions"].as_array_mut() {
        rows.retain(|row| {
            row["runtime"] != "dsh"
                || !row["runtime_session_id"]
                    .as_str()
                    .is_some_and(|id| archived.contains(id))
        });
    }
}

/// Mobile groups by cwd, while desktop groups by the durable workspace account.
/// Keep execution cwd separately in the cloud DTO so older monitors also follow
/// workspace moves and worktree parent groups without rewriting session logs.
pub(crate) fn project_mobile_workspaces(
    snapshots: &mut [Value],
    workspaces: &Value,
    index: &Value,
) {
    apply_projects(snapshots, &project_index(workspaces,index));
}

type Projects = HashMap<String,(String,String)>;

fn project_index(workspaces: &Value, index: &Value) -> Projects {
    let Some(table) = workspaces.pointer("/value/tables/workspaces").and_then(Value::as_object) else {
        return HashMap::new();
    };
    let parents = index.pointer("/value/worktreeParents");
    let mut projects = std::collections::HashMap::new();
    for (id, workspace) in table {
        let mut root = id.as_str();
        let mut seen = HashSet::from([root]);
        while let Some(parent) = parents.and_then(|rows| rows[root].as_str()) {
            if !table.contains_key(parent) || !seen.insert(parent) {
                break;
            }
            root = parent;
        }
        let Some(path) = table[root]["path"].as_str().filter(|path| !path.is_empty()) else {
            continue;
        };
        for session in workspace["sessionIds"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            projects.insert(session.to_owned(), (root.to_owned(), path.to_owned()));
        }
    }
    projects
}

fn apply_projects(snapshots: &mut [Value], projects: &Projects) {
    for snapshot in snapshots {
        let dto = &mut snapshot["dto"];
        if dto["runtime"] != "dsh" {
            continue;
        }
        let project = dto["runtime_session_id"].as_str()
            .or_else(|| dto["session_uuid"].as_str())
            .and_then(|id| projects.get(id));
        if let Some((id, path)) = project {
            if dto.get("execution_cwd").is_none() {
                dto["execution_cwd"] = dto["cwd"].clone();
            }
            dto["cwd"] = Value::from(path.clone());
            dto["workspace_id"] = Value::from(id.clone());
        }
    }
}

fn valid_gallery_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("gallery/") else {
        return false;
    };
    !rest.is_empty()
        && rest != "."
        && !rest.contains('/')
        && !rest.contains('\\')
        && !rest.contains('\0')
        && !id.contains("..")
}

#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct GalleryCatalog {
    renamed: HashMap<String, String>,
    hidden: HashSet<String>,
}

fn resolve_gallery_id(id: &str, renamed: &HashMap<String, String>) -> Option<String> {
    if !valid_gallery_id(id) {
        return None;
    }
    let mut current = id.to_string();
    let mut seen = HashSet::new();
    while let Some(next) = renamed.get(&current) {
        if !seen.insert(current.clone()) || seen.len() >= 32 {
            return None;
        }
        current = next.clone();
    }
    valid_gallery_id(&current).then_some(current)
}

// SyncedImage uses Flutter's raster decoder. Skip SVG-only portraits until
// there is a rasterizer; never publish SVG bytes under an image/png label.
const STILL_EXTENSIONS: [&str; 4] = ["png", "jpg", "jpeg", "webp"];

fn first_frame_in_dir(dir: &Path, depth: usize) -> Option<(u8, PathBuf)> {
    for name in ["frame-01.png", "frame-01.webp"] {
        let direct = dir.join(name);
        if direct.is_file() {
            return Some((0, direct));
        }
    }
    let mut stills = Vec::new();
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        if entry.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        let Ok(kind) = entry.file_type() else { continue };
        let path = entry.path();
        if kind.is_dir() && depth > 0 {
            if let Some(candidate) = first_frame_in_dir(&path, depth - 1) {
                stills.push(candidate);
            }
        } else if kind.is_file() {
            let Some(ext) = path.extension().and_then(|s| s.to_str()) else { continue };
            if !STILL_EXTENSIONS.iter().any(|e| ext.eq_ignore_ascii_case(e)) {
                continue;
            }
            let stem = path.file_stem()?.to_string_lossy().to_ascii_lowercase();
            let rank = match stem.as_str() {
                "banner" | "background" => continue,
                "frame-01" => 1,
                "avatar" | "portrait" | "still" => 2,
                _ => 3,
            };
            stills.push((rank, path));
        }
    }
    stills.into_iter().min()
}

fn gallery_avatar_still_path(avatar_root: &Path, gallery_id: &str) -> Option<PathBuf> {
    let base = avatar_root.join(gallery_id);
    if base.is_file() {
        return Some(base);
    }
    if !base.is_dir() {
        return STILL_EXTENSIONS.iter()
            .map(|ext| avatar_root.join(format!("{gallery_id}.{ext}")))
            .find(|path| path.is_file());
    }
    let base = base.canonicalize().ok()?;
    if !base.starts_with(avatar_root.join("gallery")) {
        return None;
    }
    let idle = base.join("idle");
    let preferred = (!idle.is_symlink()).then(|| first_frame_in_dir(&idle, 1)).flatten();
    if let Some((0, frame)) = preferred {
        return Some(frame);
    }
    preferred.into_iter().chain(first_frame_in_dir(&base, 1)).min_by_key(|(rank, _)| *rank)
        .map(|(_, path)| path)
}

/// One rename lookup per roster or session batch. Only gallery IDs are sent
/// as identifiers; absolute paths and inline bytes stay on the host.
pub(super) struct AvatarImages {
    root: Option<PathBuf>,
    bundled: Option<PathBuf>,
    catalog: GalleryCatalog,
}

impl AvatarImages {
    pub(super) fn configured() -> Self {
        Self::new(avatar_root_dir().as_deref())
    }

    pub(super) fn new(root: Option<&Path>) -> Self {
        Self::with_roots(root, bundled_avatar_dir().as_deref())
    }

    fn with_roots(root: Option<&Path>, bundled: Option<&Path>) -> Self {
        Self {
            root: root.and_then(|path| path.canonicalize().ok()),
            bundled: bundled.and_then(|path| path.canonicalize().ok()),
            catalog: root.and_then(|dir| std::fs::read(dir.join(".dsh-gallery.json")).ok())
                .and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default(),
        }
    }

    fn roots(&self, id: &str) -> impl Iterator<Item = &Path> {
        let fallback = self.bundled.as_deref().filter(|_| model_gallery_id(id));
        self.root.as_deref().into_iter().chain(fallback)
    }

    // Read-only equivalent of DSH initialization, once per uninitialized batch.
    fn model_seed(&self) -> Vec<(&'static str, String)> {
        MODEL_ARTWORK.iter().filter_map(|&(family, name)| {
            let id = resolve_gallery_id(&format!("gallery/{name}"), &self.catalog.renamed)?;
            if self.catalog.hidden.contains(&id) {
                return None;
            }
            self.roots(&id).find_map(|root| {
                let base = root.join(&id);
                if base.is_symlink() || !base.is_dir() {
                    return None;
                }
                let frame = gallery_avatar_still_path(root, &id)?.canonicalize().ok()?;
                let folder = frame.strip_prefix(&base).ok()?.parent()?;
                if matches!(folder.to_str(), Some("running" | "awaiting" | "error")) {
                    return None;
                }
                (matches!(frame.extension()?.to_str()?, "png" | "webp")
                    && matches!(frame.file_stem()?.to_str()?, "frame-01" | "frame-02" | "frame-03" | "frame-04")
                    && (1..=4 * 1024 * 1024).contains(&frame.metadata().ok()?.len()))
                    .then_some(())
            })?;
            Some((family, id))
        }).collect()
    }

    fn gallery_image(root: &Path, path: &Path) -> Option<Value> {
        let path = path.canonicalize().ok()?;
        if !path.starts_with(root.join("gallery")) {
            return None;
        }
        cached_image_ref(&path)
    }

    fn named_image(&self, id: &str, stem: &str) -> Option<Value> {
        self.roots(id).find_map(|root| {
            let base = root.join(id);
            STILL_EXTENSIONS.iter().find_map(|ext| {
                Self::gallery_image(root, &base.join(format!("{stem}.{ext}")))
            })
        })
    }

    pub(super) fn resolve(&self, avatar: &str) -> (Option<String>, Option<Value>) {
        let avatar = avatar.trim();
        if let Some(id) = resolve_gallery_id(avatar, &self.catalog.renamed) {
            let image = self.roots(&id).find_map(|root| {
                Self::gallery_image(root, &gallery_avatar_still_path(root, &id)?)
            });
            (Some(id), image)
        } else if avatar.starts_with("data:image/") {
            (None, crate::session_images::from_data_url(avatar))
        } else {
            (None, local_avatar_path(avatar).and_then(|path| cached_image_ref(&path)))
        }
    }
}

fn local_avatar_path(avatar: &str) -> Option<PathBuf> {
    if avatar.contains('\0') || avatar.starts_with("//") || avatar.starts_with("\\\\") {
        return None;
    }
    let path = Path::new(avatar);
    if path.components().any(|part| part == std::path::Component::ParentDir) {
        return None;
    }
    if let Some(rest) = avatar.strip_prefix("~/") {
        let home = dirs::home_dir()?.canonicalize().ok()?;
        let path = home.join(rest).canonicalize().ok()?;
        return path.starts_with(home).then_some(path);
    }
    if !path.is_absolute() {
        return None;
    }
    path.canonicalize().ok()
}

fn cached_image_ref(path: &Path) -> Option<Value> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, (u128, u64, Value)>>> = OnceLock::new();
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 {
        return None;
    }
    let mtime_nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let size = meta.len();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let cached = cache.lock().ok().and_then(|guard| guard.get(path).cloned());
    if let Some((cached_mtime, cached_size, image)) = cached {
        if cached_mtime == mtime_nanos && cached_size == size && crate::session_images::is_cached(&image) {
            return Some(image);
        }
    }
    // Validate the actual raster signature as well as the canonical file extension.
    let stored = crate::session_images::from_reference(path.to_str()?, None, None)?;
    if let Ok(mut guard) = cache.lock() {
        if guard.len() > 512 {
            guard.clear();
        }
        guard.insert(path.to_path_buf(), (mtime_nanos, size, stored.clone()));
    }
    Some(stored)
}

fn is_local_endpoint(row: &Value) -> bool {
    match row.get("endpoint_id") {
        None | Some(Value::Null) => true,
        Some(ep) => ep.get("kind").and_then(Value::as_str).unwrap_or("local") == "local",
    }
}

fn imported_session_id(row: &Value) -> Option<String> {
    let backend = row.get("backend_key").and_then(Value::as_str)?;
    let session = row.get("session_id").and_then(Value::as_str)?;
    if backend.is_empty() || session.is_empty() {
        return None;
    }
    Some(format!("{backend}:{session}"))
}

fn strip_model_suffix(value: &str) -> Option<&str> {
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    for (left, right) in [('[', ']'), ('(', ')')] {
        if let Some(inner) = value.strip_suffix(right) {
            let (base, tail) = inner.rsplit_once(left)?;
            return (!tail.contains(right)).then_some(base);
        }
    }
    if let Some((base, _)) = value.rsplit_once(':').filter(|(_, s)| digits(s)) {
        return Some(base.rsplit_once("-v").filter(|(_, s)| digits(s)).map_or(base, |(v, _)| v));
    }
    if let Some((base, date)) = value.rsplit_once(['@', '-']) {
        if date.len() == 8 && digits(date) {
            return Some(base);
        }
    }
    ["-thinking", "-preview", "-latest"].iter().find_map(|suffix| value.strip_suffix(suffix))
}

fn normalize_avatar_model(model: &str) -> String {
    const PREFIXES: &[&str] = &[
        "us.", "eu.", "ap.", "global.", "anthropic/", "anthropic.", "openai/",
        "google/", "deepseek/", "azure/", "bedrock/", "vertex/", "tencent/",
        "tclaude/", "tclaude-", "tcodex/", "tcodex-", "claude-code/",
    ];
    let lower = model.trim().to_lowercase();
    let mut name = lower.as_str();
    while let Some(rest) = PREFIXES.iter().find_map(|prefix| name.strip_prefix(prefix)) {
        name = rest.trim_start();
    }
    while let Some(rest) = strip_model_suffix(name) {
        name = rest.trim_end();
    }
    name.split(|c: char| c.is_whitespace() || matches!(c, '.' | '_' | '/' | '-'))
        .filter(|part| !part.is_empty()).collect::<Vec<_>>().join("-")
}

fn avatar_family_matches(family: &str, model: &str) -> bool {
    if family == "all" {
        return true;
    }
    let (base, variant) = family.split_once('-').unwrap_or((family, ""));
    let first = model.split('-').next().unwrap_or_default();
    let variants: &[&str] = match base {
        "claude" => &["opus", "sonnet", "haiku"],
        "gpt" => &["astra", "sol", "codex"],
        "gemini" => &["neon", "hydrogen"],
        "deepseek" => &["flash"],
        "glm" | "grok" | "kimi" | "minimax" | "qwen" | "hunyuan" | "doubao" => &[],
        _ => return false,
    };
    let matches = first == base
        || first.strip_prefix(base).is_some_and(|s| s.starts_with(|c: char| c.is_ascii_digit()))
        || (base != "deepseek" && variants.contains(&first))
        || (base == "gpt" && matches!(first, "o1" | "o3" | "o4" | "chatgpt"))
        || (base == "hunyuan" && first.strip_prefix("hy").is_some_and(|s| s.starts_with(|c: char| c.is_ascii_digit())));
    matches && (family == base || variants.contains(&variant) && model.split('-').any(|s| s == variant))
}

fn avatar_custom_matches(entry: &Value, raw: &str, model: &str) -> bool {
    let Some(value) = entry.as_str().or_else(|| entry["value"].as_str()) else {
        return false;
    };
    let matches = |haystack: &str, needle: &str| {
        !needle.is_empty() && match entry["mode"].as_str().unwrap_or("contains") {
            "contains" => haystack.contains(needle),
            "prefix" => haystack.starts_with(needle),
            "exact" => haystack == needle,
            _ => false,
        }
    };
    matches(raw, &value.trim().to_lowercase()) || matches(model, &normalize_avatar_model(value))
}

fn canonical_agent(name: &str) -> &str {
    match name {
        "tclaude" => "claude",
        "tcodex" => "codex",
        "agy" => "antigravity",
        _ => name,
    }
}

fn avatar_rules_initialized(presentation: &Value) -> bool {
    presentation["avatarRules"].is_array() || presentation["avatarRulesVersion"].as_u64().unwrap_or(0) != 0
}

// Keep source positions so matches across aliases still prefer the first
// GUI tab, then native rows, independent of the order of the lookup keys.
#[derive(Default)]
struct AvatarRows<'a> {
    rows: Vec<&'a Value>,
    aliases: HashMap<String, Vec<usize>>,
    native: HashMap<(&'a str, &'a str), Vec<usize>>,
}

impl<'a> AvatarRows<'a> {
    fn new(index: &'a Value) -> Self {
        let value = index.get("value").unwrap_or(index);
        let mut result = Self::default();
        for row in [&value["gui"]["tabs"], &value["native_sessions"]].into_iter()
            .filter_map(Value::as_array).flatten().filter(|row| is_local_endpoint(row))
        {
            let pos = result.rows.len();
            result.rows.push(row);
            if let Some(id) = row["dsh_session_id"].as_str() {
                result.aliases.entry(id.to_owned()).or_default().push(pos);
            }
            if let Some(id) = imported_session_id(row) {
                result.aliases.entry(id).or_default().push(pos);
                let pair = (row["backend_key"].as_str().unwrap(), row["session_id"].as_str().unwrap());
                result.native.entry(pair).or_default().push(pos);
            }
        }
        result
    }

    fn matching(&self, keys: &[String], backend: &str, uuid: &str) -> impl Iterator<Item = &'a Value> + '_ {
        let mut positions = Vec::new();
        for key in keys {
            if let Some(ids) = self.aliases.get(key) {
                positions.extend_from_slice(ids);
            }
        }
        if let Some(ids) = self.native.get(&(backend, uuid)) {
            positions.extend_from_slice(ids);
        }
        positions.sort_unstable();
        positions.dedup();
        positions.into_iter().map(|i| self.rows[i])
    }
}

fn resolve_session_avatar_from_index(
    rows: &AvatarRows<'_>,
    dto: &Value,
    index: &Value,
    desktop_ids: &Value,
    session_keys: &[String],
    seed: &[(&str, String)],
) -> Option<String> {
    let value = index.get("value").unwrap_or(index);
    let backend = dto.get("backend_key").and_then(Value::as_str).unwrap_or("");
    let session_uuid = dto.get("session_uuid").and_then(Value::as_str).unwrap_or("");

    let pending = value.pointer("/presentation/sessionAvatars").and_then(Value::as_object);
    let mut saved_override = None;
    let mut model = dto["model"].as_str().filter(|s| !s.trim().is_empty());
    let mut profile = dto["agent_id"].as_str().filter(|s| !s.is_empty())
        .or_else(|| dto["runtime_backend_key"].as_str()?.strip_prefix("dsh:"));
    let mut agent_type = dto["agent_type"].as_str();
    for row in rows.matching(session_keys, backend, session_uuid) {
        if let Some(avatar) = row["avatar_id"].as_str().filter(|s| !s.is_empty()) {
            return Some(avatar.to_string());
        }
        // DSH keys a manual icon reset on a never-imported tab by its stable
        // native alias, not by the runtime UUID.
        saved_override = saved_override.or_else(|| {
            let choices = pending.filter(|map| !map.is_empty())?;
            let key = super::session_catalog::native_archive_id(
                row["backend_key"].as_str()?, row["session_id"].as_str()?,
            );
            choices.get(&key)
        });
        model = model.or_else(|| row["model"].as_str().filter(|s| !s.trim().is_empty()));
        profile = profile.or_else(|| row["agent_id"].as_str());
        agent_type = agent_type.or_else(|| row["agent_type"].as_str());
    }
    if let Some(entry) = session_keys.iter().find_map(|key| pending?.get(key)).or(saved_override) {
        return entry.as_str().filter(|s| !s.is_empty()).map(str::to_string);
    }
    let presentation = &value["presentation"];
    if avatar_rules_initialized(presentation) {
        let rules = presentation["avatarRules"].as_array()?;
        let raw = model.unwrap_or_default().trim().to_lowercase();
        let normalized = normalize_avatar_model(&raw);
        let matches_agent = |name: &str| {
            name == "all" || !name.is_empty() && (
                [profile, agent_type, Some(backend)].into_iter().flatten()
                    .any(|id| canonical_agent(id) == canonical_agent(name))
                || profile.is_none() && !backend.is_empty() && (
                    desktop_ids[name] == backend || name.strip_prefix("kode-") == Some(backend)
                        || name.strip_prefix("builtin-") == Some(backend)))
        };
        let rule = rules.iter().find(|rule| {
            rule["enabled"] == true
                && rule["agents"].as_array().is_some_and(|agents| agents.iter().filter_map(Value::as_str).any(matches_agent))
                && (rule["models"]["families"].as_array().is_some_and(|families| {
                    families.iter().filter_map(Value::as_str).any(|f| avatar_family_matches(f, &normalized))
                }) || rule["models"]["custom"].as_array().is_some_and(|custom| {
                    custom.iter().any(|entry| avatar_custom_matches(entry, &raw, &normalized))
                }))
        })?;
        // null explicitly selects the built-in icon and terminates matching.
        return rule["avatarId"].as_str().filter(|s| valid_gallery_id(s)).map(str::to_owned);
    }
    if let Some(model) = model.filter(|_| !seed.is_empty()) {
        let normalized = normalize_avatar_model(model);
        if let Some((_, id)) = seed.iter().find(|(f, _)| avatar_family_matches(f, &normalized)) {
            return Some(id.clone());
        }
    }
    if backend.is_empty() && profile.is_none() {
        return None;
    }
    let avatars = value.pointer("/presentation/agentAvatars")?.as_object()?;
    let avatar = |key: &str| avatars.get(key)?.as_str().filter(|s| !s.trim().is_empty());
    profile.and_then(avatar)
        .or_else(|| avatar(backend))
        .or_else(|| avatar(&format!("kode-{backend}")))
        .or_else(|| avatar(&format!("builtin-{backend}")))
        .or_else(|| {
            desktop_ids.as_object()?.iter()
                .filter(|(_, key)| key.as_str() == Some(backend))
                .find_map(|(id, _)| avatar(id))
        })
        .map(str::to_owned)
}

/// A session DTO's own identities: runtime/native ids and its GUI principal.
fn seed_session_keys(dto: &Value, local_id: Option<u64>) -> Vec<String> {
    let mut seed_keys: Vec<String> = Vec::new();
    for field in ["runtime_session_id", "session_uuid", "native_thread_id"] {
        if let Some(s) = dto.get(field).and_then(Value::as_str).filter(|s| !s.is_empty()) {
            if !seed_keys.iter().any(|k| k == s) {
                seed_keys.push(s.to_string());
            }
        }
    }
    if let Some(local_id) = local_id {
        seed_keys.push(format!("kode:runtime:gui:{local_id}"));
    }
    seed_keys
}

fn expand_keys(seeds: &[String], alias_graph: &HashMap<String, std::collections::HashSet<String>>) -> Vec<String> {
    let mut session_keys: Vec<String> = Vec::new();
    for seed in seeds {
        for alias in crate::messaging::bot_prompt::expand_session_key(seed, alias_graph) {
            if !session_keys.iter().any(|k| k == &alias) {
                session_keys.push(alias);
            }
        }
    }
    session_keys
}

/// Every alias of every snapshot, in snapshot order.
pub(crate) fn snapshot_session_keys(snapshots: &[Value], index_doc: &Value) -> Vec<Vec<String>> {
    let alias_graph = crate::messaging::bot_prompt::build_session_aliases(index_doc, snapshots);
    snapshots
        .iter()
        .map(|snapshot| expand_keys(&seed_session_keys(&snapshot["dto"], snapshot.get("local_id").and_then(Value::as_u64)), &alias_graph))
        .collect()
}

fn path_within(child: &str, parent: &Path) -> bool {
    let child_path = Path::new(child);
    child_path == parent || child_path.starts_with(parent)
}

/// The roster's runtime-wide main aliases. `/api/v1/messaging/workbench/bots`
/// serves the same expansion (`main_aliases`), and DSH uses it to resolve a
/// bot's live main conversation when `main_session` points at an exited one.
/// Cached by the publications and documents that can change it so WS events
/// and `/api/v1/sessions` do not rescan thousands of cold runtime rows.
static MAIN_ALIAS_CACHE: OnceLock<
    Mutex<Option<((u64, u64, u64, u64), HashMap<String, HashSet<String>>)>>,
> = OnceLock::new();

pub(super) fn main_aliases_for(
    ctx: &crate::Ctx,
    bots_doc: &Value,
    index_doc: &Value,
) -> HashMap<String, HashSet<String>> {
    let key = (
        ctx.runtimes.identity_key(),
        bots_doc["revision"].as_u64().unwrap_or(0),
        index_doc["revision"].as_u64().unwrap_or(0),
        ctx.runtimes.generation(),
    );
    let cache = MAIN_ALIAS_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((cached, aliases)) = guard.as_ref() {
            if *cached == key {
                return aliases.clone();
            }
        }
    }
    let roster: Roster = bots_doc
        .get("value")
        .filter(|v| !v.is_null())
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let graph = crate::messaging::bot_prompt::build_session_aliases(
        index_doc,
        &ctx.runtimes.shared_identities(),
    );
    let aliases = crate::messaging::bot_prompt::main_session_aliases(&roster, &graph);
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((key, aliases.clone()));
    }
    aliases
}

/// Choose at most one live main conversation per bot. The stored pointer wins
/// when it is still listed; otherwise the alias expansion (which bridges cold
/// runtime rows sharing a CLI thread to the live successor) resolves it. Only
/// one owner per bot is kept, so adopted helpers and historical rows never
/// become `main` on a phone.
fn main_conversation_owners(
    snapshots: &[Value],
    roster: &Roster,
    main_aliases: &HashMap<String, HashSet<String>>,
    alias_graph: &HashMap<String, HashSet<String>>,
) -> HashMap<usize, String> {
    // bot id -> (rank, public id, snapshot index); highest wins.
    let mut best: HashMap<&str, (u8, u64, usize)> = HashMap::new();
    for (index, snapshot) in snapshots.iter().enumerate() {
        let dto = &snapshot["dto"];
        if !dto.is_object() {
            continue;
        }
        let seed_keys = seed_session_keys(dto, snapshot.get("local_id").and_then(Value::as_u64));
        let session_keys = expand_keys(&seed_keys, alias_graph);
        let id = dto["id"]
            .as_u64()
            .or_else(|| snapshot["local_id"].as_u64())
            .unwrap_or(0);
        let live = dto["status"] != "exited";
        let runtime = dto["runtime"].as_str().unwrap_or("gui");
        for bot in &roster.bots {
            let Some(aliases) = main_aliases.get(&bot.id) else {
                continue;
            };
            let Some(main) = &bot.main_session else {
                continue;
            };
            let bridged = session_keys.len() > seed_keys.len();
            // An "exact" match means the row itself carries the stored
            // pointer, not merely an alias that expands to it.
            let exact = seed_keys.iter().any(|key| key == &main.session_id)
                && (main.runtime.is_empty() || main.runtime == runtime || bridged);
            if !exact && !(bridged && session_keys.iter().any(|key| aliases.contains(key))) {
                continue;
            }
            // A live conversation wins over an exited pointer, an exact
            // pointer wins over an alias successor; newer sessions win ties.
            let rank = u8::from(live) * 4 + u8::from(exact) * 2 + u8::from(bridged);
            let candidate = (rank, id, index);
            if best
                .get(bot.id.as_str())
                .is_none_or(|current| *current < candidate)
            {
                best.insert(bot.id.as_str(), candidate);
            }
        }
    }
    best.into_iter()
        .map(|(bot_id, (_, _, index))| (index, bot_id.to_string()))
        .collect()
}

/// Attach bot identity (`bot_id`, `bot_name`, `bot_tagline`, `bot_kind`, `banner`)
/// and synced gallery artwork (`avatar_id`, `avatar_image`, `background_image`,
/// `banner_image`) to session DTOs so mobile clients and remote desktops receive
/// the same partner identity, avatars, and backgrounds as desktop GUI/DSH.
/// `main_aliases` is the roster's runtime-wide alias expansion: DSH resolves a
/// bot's main conversation through it when `main_session` goes stale.
pub(crate) fn project_session_identity(
    snapshots: &mut [Value],
    bots_doc: &Value,
    index_doc: &Value,
    desktop_ids: &Value,
    avatar_root: Option<&Path>,
    main_aliases: &HashMap<String, HashSet<String>>,
) -> Vec<Vec<String>> {
    let graph = super::bot_prompt::build_session_aliases(index_doc, snapshots);
    project_with_graph(snapshots, bots_doc, index_doc, desktop_ids, avatar_root, main_aliases, &graph)
}

fn project_with_graph(
    snapshots: &mut [Value],
    bots_doc: &Value,
    index_doc: &Value,
    desktop_ids: &Value,
    avatar_root: Option<&Path>,
    main_aliases: &HashMap<String, HashSet<String>>,
    alias_graph: &HashMap<String, HashSet<String>>,
) -> Vec<Vec<String>> {
    let avatar_rows = AvatarRows::new(index_doc);
    let mut keys = Vec::with_capacity(snapshots.len());
    let roster: Roster = bots_doc
        .get("value")
        .filter(|v| !v.is_null())
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let bots_root = roster.root();
    let bots_by_id: HashMap<&str, &crate::messaging::bots::Bot> = roster
        .bots
        .iter()
        .map(|b| (b.id.as_str(), b))
        .collect();
    let avatars = AvatarImages::new(avatar_root);
    let seed = if avatar_rules_initialized(&index_doc.get("value").unwrap_or(index_doc)["presentation"]) {
        Vec::new()
    } else {
        avatars.model_seed()
    };
    let main_owners = main_conversation_owners(snapshots, &roster, main_aliases, &alias_graph);

    for (index, snapshot) in snapshots.iter_mut().enumerate() {
        let local_id = snapshot.get("local_id").and_then(Value::as_u64);
        let dto = &mut snapshot["dto"];
        if !dto.is_object() {
            keys.push(Vec::new());
            continue;
        }
        let seed_keys = seed_session_keys(dto, local_id);
        keys.push(expand_keys(&seed_keys, &alias_graph));
        let session_keys = &keys[index];
        let exec_cwd = dto
            .get("execution_cwd")
            .and_then(Value::as_str)
            .or_else(|| dto.get("cwd").and_then(Value::as_str))
            .unwrap_or("");

        // 1. Resolve owning bot: main conversation -> adopted -> bot home
        // directory. Cross-runtime aliases keep bot ownership intact across
        // TUI <-> DSH switches, and a stale `main_session` pointer still finds
        // its live successor through the roster's `main_aliases`.
        let mut matched_bot: Option<(&crate::messaging::bots::Bot, &'static str)> = main_owners
            .get(&index)
            .and_then(|bot_id| bots_by_id.get(bot_id.as_str()))
            .map(|bot| (*bot, "main"));
        if matched_bot.is_none() {
            for key in session_keys {
                if let Some(bot_id) = roster.adopted.get(key) {
                    if let Some(bot) = bots_by_id.get(bot_id.as_str()) {
                        matched_bot = Some((*bot, "adopted"));
                        break;
                    }
                }
            }
        }
        if matched_bot.is_none() && !exec_cwd.is_empty() {
            for bot in &roster.bots {
                let home = bots_root.join(&bot.id);
                if path_within(exec_cwd, &home) {
                    matched_bot = Some((bot, "subtask"));
                    break;
                }
            }
        }

        if let Some((bot, kind)) = matched_bot {
            dto["bot_id"] = json!(bot.id);
            dto["bot_name"] = json!(bot.name);
            dto["bot_kind"] = json!(kind);
            if let Some(tagline) = bot.tagline.as_deref().filter(|t| !t.trim().is_empty()) {
                dto["bot_tagline"] = json!(tagline);
            }
            if let Some(banner) = bot.banner.as_deref().filter(|b| !b.trim().is_empty()) {
                dto["banner"] = json!(banner);
            }
        }

        // 2. Only local configuration may name a host file. A runtime-supplied
        // avatar_id can select gallery artwork, never a path on this host.
        let raw_avatar = matched_bot
            .filter(|(_, kind)| *kind == "main")
            .and_then(|(bot, _)| bot.avatar.as_deref().filter(|a| !a.trim().is_empty()))
            .map(str::to_string)
            .or_else(|| {
                dto.get("avatar_id")
                    .and_then(Value::as_str)
                    .filter(|a| valid_gallery_id(a))
                    .map(str::to_string)
            })
            .or_else(|| resolve_session_avatar_from_index(&avatar_rows, dto, index_doc, desktop_ids, session_keys, &seed));

        let Some(raw_avatar) = raw_avatar else { continue };
        let (gallery_id, image) = avatars.resolve(&raw_avatar);
        if let Some(image) = image {
            dto["avatar_image"] = image;
        }
        let Some(id) = gallery_id else { continue };
        dto["avatar_id"] = json!(id);
        for (stem, field) in [("background", "background_image"), ("banner", "banner_image")] {
            if let Some(image) = avatars.named_image(&id, stem) {
                dto[field] = image;
            }
        }
    }
    keys
}

fn missing_dsh_title(dto: &Value) -> bool {
    dto["runtime"] == "dsh" && !dto["title"].as_str().is_some_and(crate::runtime::usable_session_title)
}

/// Read the local registration table once per incomplete batch. Do not use
/// the federated catalog here: it can write the index and re-enter projection.
fn project_registered_titles(store: &super::Store, snapshots: &mut [Value]) {
    if !snapshots.iter().any(|s| missing_dsh_title(&s["dto"])) {
        return;
    }
    let titles: HashMap<_, _> = match store.sessions() {
        Ok(rows) => rows
            .into_iter()
            .filter(|s| crate::runtime::usable_session_title(&s.title))
            .map(|s| (s.address.session_id, s.title))
            .collect(),
        Err(error) => {
            tracing::warn!(%error, "registered session titles unavailable");
            return;
        }
    };
    for snapshot in snapshots {
        let dto = &mut snapshot["dto"];
        if !missing_dsh_title(dto) {
            continue;
        }
        let id = dto["runtime_session_id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .or_else(|| dto["session_uuid"].as_str());
        if let Some(title) = id.and_then(|id| titles.get(id)) {
            dto["title"] = json!(title);
            // The runtime also bootstraps from this view. A registration
            // must not make a placeholder checkpoint look authoritative.
            if let Some(fields) = dto.as_object_mut() {
                fields.remove("cold_stamp");
            }
        }
    }
}

// DSH publishes `runtime_backend_key: dsh:<profile>` and normally a model.
// Older cold snapshots may only have a session identity and a saved binding.
fn fill_avatar_bindings(snapshots: &mut [Value], agents: &Value, profiles: &HashMap<String,usize>) {
    for snapshot in snapshots {
        let dto = &mut snapshot["dto"];
        if !dto.is_object() {
            continue;
        }
        let published = dto["agent_id"].as_str()
            .or_else(|| dto["runtime_backend_key"].as_str()?.strip_prefix("dsh:"));
        let binding = ["runtime_session_id", "session_uuid"].iter()
            .filter_map(|key| dto[*key].as_str())
            .find_map(|id| agents["bindings"].get(id))
            .filter(|b| published.is_none_or(|id| b["profile"]["id"] == id))
            .unwrap_or(&Value::Null);
        let profile = if binding["profile"].is_object() {
            &binding["profile"]
        } else {
            published.and_then(|id| profiles.get(id).and_then(|i| agents["profiles"].get(*i))).unwrap_or(&Value::Null)
        };
        if dto["agent_id"].is_null() && binding["profile"]["id"].is_string() {
            dto["agent_id"] = binding["profile"]["id"].clone();
        }
        if dto["agent_type"].is_null() && profile["type"].is_string() {
            dto["agent_type"] = profile["type"].clone();
        }
        if dto["model"].as_str().is_none_or(|s| s.trim().is_empty()) && binding["model"].is_string() {
            dto["model"] = binding["model"].clone();
        }
    }
}

type Graph = HashMap<String,HashSet<String>>;

#[derive(Default)]
struct Projection {
    projects: Projects,
    profiles: HashMap<String,usize>,
    archived: HashSet<String>,
    aliases: Graph,
}

impl Projection {
    fn get(ctx: &crate::Ctx, workspaces: &Value, index: &Value, agents: &Value, document: &Value) -> Arc<Self> {
        static CACHE: OnceLock<Mutex<Option<([u64;5],Arc<Projection>)>>> = OnceLock::new();
        let cache = CACHE.get_or_init(Default::default);
        let rev = |v: &Value| v["revision"].as_u64().unwrap_or(0);
        let key = [ctx.runtimes.identity_key(),rev(workspaces),rev(index),rev(agents),rev(document)];
        if let Ok(guard) = cache.lock() {
            if let Some((_, cached)) = guard.as_ref().filter(|(stamp,_)| *stamp == key) {
                return cached.clone();
            }
        }
        let mut archived = HashSet::new();
        archived.extend(workspaces.pointer("/value/global/archivedSessionIds").and_then(Value::as_array).into_iter().flatten().filter_map(|v| v.as_str().map(str::to_owned)));
        archived.extend(workspaces.pointer("/value/tables/workspaces").and_then(Value::as_object).into_iter().flatten()
            .flat_map(|(_, table)| table["archivedSessionIds"].as_array().into_iter().flatten().filter_map(|v| v.as_str().map(str::to_owned))));
        {
            for (id, row) in super::session_lifecycle::state_document(&document["value"]) {
                if matches!(row.state, super::session_lifecycle::State::Archived | super::session_lifecycle::State::Purged) {
                    archived.insert(id);
                }
            }
        }
        let built = Arc::new(Self {
            projects: project_index(workspaces, index),
            profiles: agents["value"]["profiles"].as_array().into_iter().flatten().enumerate()
                .filter_map(|(i,p)| Some((p["id"].as_str()?.to_owned(),i))).collect(),
            archived,
            aliases: super::bot_prompt::build_session_aliases(index, &[]),
        });
        if let Ok(mut guard) = cache.lock() { *guard = Some((key, built.clone())); }
        built
    }

    // Only materialize index edges reachable from this request's sessions.
    fn graph(&self, snapshots: &[Value]) -> Graph {
        let mut graph = super::bot_prompt::build_session_aliases(&Value::Null, snapshots);
        let mut todo: Vec<_> = graph.keys().cloned().collect();
        for row in snapshots {
            todo.extend(seed_session_keys(&row["dto"], row["local_id"].as_u64()));
        }
        let mut seen = HashSet::new();
        while let Some(id) = todo.pop() {
            if !seen.insert(id.clone()) { continue; }
            if let Some(edges) = self.aliases.get(&id) {
                todo.extend(edges.iter().cloned());
                graph.entry(id).or_default().extend(edges.iter().cloned());
            }
        }
        graph
    }
}

// A live event carries only the changed DTO. Use the same winner selection
// as the directory without loading transcripts or decorating every session.
fn directory_owners(ctx: &crate::Ctx, bots: &Value, index: &Value, aliases: &Graph) -> HashMap<String, u64> {
    let rows = ctx.runtimes.shared_identities();
    let graph = super::bot_prompt::build_session_aliases(index, &rows);
    let roster: Roster = serde_json::from_value(bots["value"].clone()).unwrap_or_default();
    let mains = main_conversation_owners(&rows, &roster, aliases, &graph);
    let mut owners = HashMap::new();
    for row in rows.iter().filter(|row| row["dto"]["status"] != "exited") {
        let Some(id) = row["local_id"].as_u64() else { continue };
        for key in expand_keys(&seed_session_keys(&row["dto"], Some(id)), &graph) {
            owners.entry(key).or_insert(id);
        }
    }
    for (i, bot) in mains {
        if let (Some(id), Some(keys)) = (rows[i]["local_id"].as_u64(), aliases.get(&bot)) {
            owners.extend(keys.iter().cloned().map(|key| (key, id)));
        }
    }
    owners
}

/// Run workspace + bot + gallery artwork projection against a live `Ctx`
/// for both Cloud Sync snapshots and direct `/api/v1/sessions` / `/ws` callers.
pub(crate) fn project_ctx_sessions(ctx: &crate::Ctx, snapshots: &mut [Value]) {
    if snapshots.is_empty() { return; }
    let store = ctx.runtimes.workbench_store.lock().upgrade();
    if let Some(store) = store {
        project_registered_titles(&store, snapshots);
        let workspaces = store.shared_document("workspaces").unwrap_or_else(|error| {
            tracing::warn!(%error, "mobile workspace projection unavailable");
            Arc::new(Value::Null)
        });
        let index = store.shared_document("session-index").unwrap_or_else(|error| {
            tracing::warn!(%error, "mobile session-index projection unavailable");
            Arc::new(Value::Null)
        });
        let bots = store.shared_document("bots").unwrap_or_else(|error| {
            tracing::warn!(%error, "mobile bot projection unavailable");
            Arc::new(Value::Null)
        });

        let avatar_root = avatar_root_dir();
        let main_aliases = main_aliases_for(ctx, &bots, &index);
        // The registry also holds all bindings. Avoid loading it on the
        // directory hot path when there is no per-Agent artwork to resolve.
        let presentation = &index["value"]["presentation"];
        let needs_profiles = if avatar_rules_initialized(presentation) {
            presentation["avatarRules"].as_array().is_some_and(|rules| {
                rules.iter().any(|rule| rule["enabled"] == true
                    && rule["agents"].as_array().is_some_and(|ids| !ids.iter().any(|id| id == "all")))
                || !rules.is_empty() && snapshots.iter().any(|s| s["dto"]["runtime"] == "dsh"
                    && s["dto"]["model"].as_str().is_none_or(|model| model.trim().is_empty()))
            })
        } else {
            presentation["agentAvatars"].as_object().is_some_and(|map| !map.is_empty())
        };
        let agents = if needs_profiles {
            store.shared_document("agents").unwrap_or_default()
        } else {
            Arc::new(Value::Null)
        };
        let lifecycle = store.shared_document(super::session_lifecycle::DOCUMENT).unwrap_or_default();
        let projection = Projection::get(ctx, &workspaces, &index, &agents, &lifecycle);
        apply_projects(snapshots, &projection.projects);
        let graph = projection.graph(snapshots);
        if agents["value"].is_object() {
            fill_avatar_bindings(snapshots, &agents["value"], &projection.profiles);
        }
        let keys = project_with_graph(
            snapshots,
            &bots,
            &index,
            &agents["value"]["desktop_ids"],
            avatar_root.as_deref(),
            &main_aliases,
            &graph,
        );
        let tree = store.shared_document(super::session_tree::DOCUMENT).unwrap_or_else(|_| Arc::new(Value::Null));
        crate::session_subagents::project_ctx(ctx, snapshots);
        // Only linked children and their parents need the runtime log read;
        // an unlinked directory entry must not cost a scan on this hot path.
        let empty = serde_json::Map::new();
        let rows = tree["value"]["links"].as_object().unwrap_or(&empty);
        let mut linked: HashSet<String> = rows.keys().cloned().collect();
        linked.extend(rows.values().filter_map(|row| row["parent"].as_str().map(str::to_owned)));
        let linked_ids: HashSet<_> = rows.values()
            .flat_map(|row| [row["parent_id"].as_u64(), row["child_id"].as_u64()])
            .flatten()
            .collect();
        let ids: Vec<u64> = snapshots.iter().enumerate().filter_map(|(i, s)| {
            let id = s["local_id"].as_u64().or_else(|| s["dto"]["id"].as_u64())?;
            let dto = &s["dto"];
            let main_linked = dto["bot_kind"] == "main"
                && dto["bot_id"].as_str().and_then(|bot| main_aliases.get(bot)).is_some_and(|aliases| {
                    aliases.iter().any(|key| linked.contains(key)
                        || key.parse::<u64>().is_ok_and(|key| linked_ids.contains(&key)))
                });
            (main_linked || dto["subagents"].as_array().is_some_and(|items| !items.is_empty()) || linked_ids.contains(&id)
                || keys.get(i).into_iter().flatten().any(|key| linked.contains(key))).then_some(id)
        }).collect();
        let activity = ctx.runtimes.activity(&ids);
        for snapshot in snapshots.iter_mut() {
            let id = snapshot["local_id"].as_u64().or_else(|| snapshot["dto"]["id"].as_u64());
            if let Some(floor) = id.and_then(|id| activity.get(&id)).and_then(|act| act.recent_turn_floor) {
                snapshot["dto"]["recent_turn_floor"] = json!(floor);
            }
        }
        let single_child = snapshots.len() == 1 && (keys[0].iter().any(|key| rows.contains_key(key))
            || rows.values().any(|row| row["child_id"].as_u64().is_some_and(|id| ids.contains(&id))));
        let owners = if single_child {
            directory_owners(ctx, &bots, &index, &main_aliases)
        } else {
            HashMap::new()
        };
        super::session_tree::project(snapshots, &keys, &tree, &main_aliases, &activity, &projection.archived, &owners);
        if single_child {
            let dto = &mut snapshots[0]["dto"];
            if let Some(parent) = dto["parent_session_id"].as_u64() {
                let parent_activity = ctx.runtimes.activity(&[parent]);
                if let Some(floor) = parent_activity.get(&parent).and_then(|a| a.recent_turn_floor) {
                    dto["child_recent_floor"] = json!(floor);
                }
            }
        }
    } else {
        crate::session_subagents::project_ctx(ctx, snapshots);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn registered_titles_only_fill_missing_dsh_snapshots_without_writes() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&dir.path().join("runtime.sqlite")).unwrap();
        let store = std::sync::Arc::new(
            crate::messaging::Store::open(&dir.path().join("sessions.sqlite"), "local").unwrap(),
        );
        *ctx.runtimes.workbench_store.lock() = std::sync::Arc::downgrade(&store);
        store.register(crate::messaging::model::RegisterRequest {
            session_id: "cold".into(),
            runtime: "dsh".into(),
            title: "Saved".into(),
            owner_token: None,
        }).unwrap();
        let mut snapshots = vec![
            json!({"dto":{"runtime":"dsh","runtime_session_id":"cold","title":"未命名会话","cold_stamp":"bad"}}),
            json!({"dto":{"runtime":"dsh","session_uuid":"cold"}}),
            json!({"dto":{"runtime":"dsh","runtime_session_id":"cold","title":"New","cold_stamp":"good"}}),
            json!({"dto":{"runtime":"gui","runtime_session_id":"cold","title":"未命名会话"}}),
            json!({"dto":{"runtime":"dsh","runtime_session_id":"other","session_uuid":"cold","title":""}}),
        ];
        project_ctx_sessions(&ctx, &mut snapshots);
        for (row, expected) in snapshots.iter().zip(["Saved", "Saved", "New", "未命名会话", ""]) {
            assert_eq!(row["dto"]["title"], expected);
        }
        assert!(snapshots[0]["dto"].get("cold_stamp").is_none());
        assert_eq!(snapshots[2]["dto"]["cold_stamp"], "good");
        assert_eq!(store.sessions().unwrap()[0].title, "Saved");
        assert!(ctx.runtimes.snapshots().is_empty());
    }

    #[test]
    fn avatar_model_contract_matches_dsh_fixtures() {
        let cases: Vec<[String; 3]> = serde_json::from_str(include_str!(
            "../../../../integrations/dsh/test/avatar-model-cases.json"
        )).unwrap();
        for [input, normalized, family] in cases {
            assert_eq!(normalize_avatar_model(&input), normalized, "{input}");
            assert!(avatar_family_matches(&family, &normalized), "{input}");
            for (base, _) in MODEL_ARTWORK {
                assert_eq!(avatar_family_matches(base, &normalized), family.starts_with(base), "{input}");
            }
        }
        let raw = "tcodex/gpt-6.3-astra-latest[fast]";
        let normalized = normalize_avatar_model(raw);
        for selector in [
            json!("6-3"), json!({"mode":"prefix","value":"TCODEX/"}),
            json!({"mode":"contains","value":"[FAST]"}),
            json!({"mode":"exact","value":"OpenAI/GPT-6-3-Astra"}),
        ] {
            assert!(avatar_custom_matches(&selector, raw, &normalized), "{selector}");
        }
        assert!(!avatar_custom_matches(&json!({"mode":"exact","value":"GPT"}), raw, &normalized));
        assert!(!avatar_family_matches("gpt-sol", "gpt-6-3-astra"));
        assert!(!avatar_family_matches("deepseek-flash", "gemini-flash"));
    }

    #[test]
    fn indexed_avatar_matches_keep_source_order_and_exclude_remote_rows() {
        let index = json!({"gui":{"tabs":[
            {"dsh_session_id":"a","endpoint_id":{"kind":"ssh"}},
            {"dsh_session_id":"b","backend_key":"x","session_id":"1"},
            {"dsh_session_id":"a"}]},
            "native_sessions":[{"backend_key":"x","session_id":"1"}]});
        let rows = AvatarRows::new(&index);
        let hits: Vec<_> = rows.matching(&["a".into(), "b".into(), "x:1".into()], "x", "1").collect();
        assert_eq!(hits, vec![&index["gui"]["tabs"][1], &index["gui"]["tabs"][2], &index["native_sessions"][0]]);
        assert_eq!(rows.matching(&[], "x", "1").count(), 2);
        assert_eq!(rows.matching(&["x:1".into()], "", "").count(), 2);
    }

    #[test]
    fn ordered_avatar_rules_respect_session_null_aliases_and_saved_model() {
        let dto = json!({"backend_key":"agy","runtime_backend_key":"dsh:work","session_uuid":"s"});
        let ids = json!({"team":"agy"});
        let mut index = json!({
            "gui":{"tabs":[{"backend_key":"agy","session_id":"s","model":"tclaude-claude-opus-4.6"}]},
            "presentation":{"agentAvatars":{"agy":"gallery/legacy"},"avatarRules":[
                {"enabled":false,"agents":["all"],"models":{"families":["all"]},"avatarId":"gallery/off"},
                {"enabled":true,"agents":["work"],"models":{"custom":[{"mode":"exact","value":"Claude-Opus-4-6"}]},"avatarId":"gallery/work"},
                {"enabled":true,"agents":["antigravity"],"models":{"families":["claude"]},"avatarId":null},
                {"enabled":true,"agents":["all"],"models":{"families":["all"]},"avatarId":"gallery/default"}
            ]}
        });
        let resolve = |index: &Value, dto: &Value| {
            resolve_session_avatar_from_index(&AvatarRows::new(index), dto, index, &ids, &["s".into()], &[])
        };
        assert_eq!(resolve(&index, &dto).as_deref(), Some("gallery/work"));
        assert_eq!(resolve(&index, &json!({"backend_key":"agy","session_uuid":"s"})), None);
        assert_eq!(resolve(&index, &json!({})).as_deref(), Some("gallery/default"));
        let alias = super::super::session_catalog::native_archive_id("agy", "s");
        index["presentation"]["sessionAvatars"] = json!({(alias):null});
        assert_eq!(resolve(&index, &dto), None);
        index["presentation"]["sessionAvatars"] = json!({"s":null});
        assert_eq!(resolve(&index, &dto), None);
        index["gui"]["tabs"][0]["avatar_id"] = json!("gallery/manual");
        assert_eq!(resolve(&index, &dto).as_deref(), Some("gallery/manual"));
        for presentation in [json!({"avatarRules":[]}), json!({"avatarRulesVersion":1})] {
            let mut migrated = json!({"presentation":presentation});
            migrated["presentation"]["agentAvatars"] = json!({"agy":"gallery/legacy"});
            assert_eq!(resolve(&migrated, &dto), None);
        }
    }

    #[test]
    fn bundled_models_seed_and_sync_without_user_gallery() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("missing");
        let avatars = AvatarImages::new(Some(&root));
        let seed = avatars.model_seed();
        assert_eq!(seed.len(), 11);
        for (family, name) in MODEL_ARTWORK {
            let id = format!("gallery/{name}");
            assert!(seed.contains(&(family, id.clone())));
            let (resolved, image) = avatars.resolve(&id);
            assert_eq!(resolved.as_ref(), Some(&id));
            assert_eq!(image.unwrap()["mime"], "image/webp");
            assert_eq!(avatars.named_image(&id, "background").unwrap()["mime"], "image/webp");
        }
        let dto = json!({"runtime":"dsh","runtime_session_id":"s","model":"gpt-6-astra"});
        let project = |presentation| {
            let mut batch = [json!({"dto":dto})];
            project_session_identity(&mut batch, &Value::Null, &json!({"presentation":presentation}),
                                     &Value::Null, Some(&root), &HashMap::new());
            batch[0]["dto"].clone()
        };
        let fresh = project(json!({}));
        assert_eq!(fresh["avatar_id"], "gallery/GPT娘");
        assert_eq!(fresh["avatar_image"]["mime"], "image/webp");
        assert_eq!(fresh["background_image"]["mime"], "image/webp");
        assert!(project(json!({"avatarRulesVersion":1,"avatarRules":[]}))["avatar_id"].is_null());
        assert!(!root.exists());

        let gallery = root.join("gallery/GPT娘");
        std::fs::create_dir_all(gallery.join("idle")).unwrap();
        std::fs::write(gallery.join("idle/frame-01.png"), b"\x89PNG\r\n\x1a\nmine").unwrap();
        let partial = project(json!({}));
        assert_eq!(partial["avatar_image"]["mime"], "image/png");
        assert_eq!(partial["background_image"], fresh["background_image"]);
        std::fs::write(gallery.join("background.jpg"), b"\xff\xd8\xff").unwrap();
        assert_eq!(project(json!({}))["background_image"]["mime"], "image/jpeg");
        std::fs::write(root.join(".dsh-gallery.json"), r#"{"hidden":["gallery/GPT娘"]}"#).unwrap();
        assert_eq!(AvatarImages::new(Some(&root)).model_seed().len(), 10);
    }

    #[test]
    fn projects_model_artwork_before_and_after_migration() {
        let dir = tempfile::tempdir().unwrap();
        let idle = dir.path().join("gallery/desk/idle");
        std::fs::create_dir_all(&idle).unwrap();
        std::fs::write(idle.join("frame-01.png"), b"\x89PNG\r\n\x1a\nimage").unwrap();
        std::fs::write(dir.path().join(".dsh-gallery.json"),
            r#"{"renamed":{"gallery/GPT娘":"gallery/desk"}}"#).unwrap();
        let agents = json!({"bindings":{"s":{"profile":{"id":"worker","type":"tclaude"},"model":"tcodex-gpt-6-astra"}}});
        let mut batch = vec![json!({"dto":{"runtime":"dsh","runtime_session_id":"s","backend_key":"worker"}})];
        fill_avatar_bindings(&mut batch, &agents, &HashMap::new());
        let rules = json!({"value":{"presentation":{"avatarRules":[
            {"enabled":true,"agents":["claude"],"models":{"families":["gpt-astra"]},"avatarId":"gallery/GPT娘"}
        ]}}});
        for index in [json!({"value":{}}), rules.clone()] {
            let mut snapshots = batch.clone();
            project_session_identity(&mut snapshots, &Value::Null, &index, &Value::Null, Some(dir.path()), &HashMap::new());
            assert_eq!(snapshots[0]["dto"]["avatar_id"], "gallery/desk");
            assert!(snapshots[0]["dto"]["avatar_image"]["id"].is_string());
        }
    }

    #[test]
    fn only_main_uses_partner_avatar_while_children_keep_session_and_model_artwork() {
        let dir = tempfile::tempdir().unwrap();
        let bots = json!({"value":{
            "root":dir.path(),
            "bots":[{"id":"bot","name":"Bot","backend_key":"claude","avatar":"gallery/partner",
                     "main_session":{"runtime":"dsh","session_id":"main"}}],
            "adopted":{"adopted":"bot","manual":"bot"}
        }});
        let index = json!({"value":{"presentation":{"avatarRules":[
            {"enabled":true,"agents":["all"],"models":{"families":["deepseek"]},"avatarId":"gallery/DeepSeek娘"},
            {"enabled":true,"agents":["all"],"models":{"families":["gemini"]},"avatarId":"gallery/Gemini娘"}
        ]}}});
        let mut batch = vec![
            json!({"dto":{"runtime":"dsh","runtime_session_id":"main","avatar_id":"gallery/manual"}}),
            json!({"dto":{"runtime":"dsh","runtime_session_id":"adopted","model":"deepseek-v3"}}),
            json!({"dto":{"runtime":"dsh","runtime_session_id":"sub","model":"gemini-pro","cwd":dir.path().join("bot/task")}}),
            json!({"dto":{"runtime":"dsh","runtime_session_id":"manual","avatar_id":"gallery/manual","model":"gemini-pro"}}),
        ];
        let aliases = test_main_aliases(&bots, &index, &batch);
        project_session_identity(&mut batch, &bots, &index, &Value::Null, Some(dir.path()), &aliases);
        for (snapshot, (kind, avatar)) in batch.iter().zip([
            ("main", "gallery/partner"),
            ("adopted", "gallery/DeepSeek娘"),
            ("subtask", "gallery/Gemini娘"),
            ("adopted", "gallery/manual"),
        ]) {
            assert_eq!(snapshot["dto"]["bot_id"], "bot");
            assert_eq!(snapshot["dto"]["bot_kind"], kind);
            assert_eq!(snapshot["dto"]["avatar_id"], avatar);
        }
    }

    #[test]
    fn codebuddy_avatar_prefers_session_then_backend_and_profile_aliases() {
        let dto = json!({"backend_key":"codebuddy"});
        let ids = json!({"team-buddy":"codebuddy","other":"codex"});
        let mut index = json!({"presentation":{"agentAvatars":{
            "codebuddy":"gallery/native", "kode-codebuddy":"gallery/kode",
            "builtin-codebuddy":"gallery/builtin", "team-buddy":"gallery/team","other":"gallery/other"
        }}});
        let resolve = |index: &Value| resolve_session_avatar_from_index(&AvatarRows::new(index), &dto, index, &ids, &["s".into()], &[]);
        for (key, expected) in [
            ("codebuddy", "gallery/native"), ("kode-codebuddy", "gallery/kode"),
            ("builtin-codebuddy", "gallery/builtin"), ("team-buddy", "gallery/team"),
        ] {
            assert_eq!(resolve(&index).as_deref(), Some(expected));
            index["presentation"]["agentAvatars"][key] = Value::Null;
        }
        assert_eq!(resolve(&index), None);
        index["presentation"]["agentAvatars"]["kode-codebuddy"] = json!("gallery/kode");
        index["presentation"]["sessionAvatars"] = json!({"s":"gallery/session"});
        assert_eq!(resolve(&index).as_deref(), Some("gallery/session"));
        index["presentation"]["sessionAvatars"]["s"] = Value::Null;
        assert_eq!(resolve(&index), None);
    }

    /// The projection normally receives the runtime-wide expansion from
    /// `main_aliases_for`; tests build it from their own snapshots so the
    /// fixture states exactly which aliases the roster would have served.
    fn test_main_aliases(
        bots_doc: &Value,
        index_doc: &Value,
        snapshots: &[Value],
    ) -> HashMap<String, HashSet<String>> {
        let roster: Roster = serde_json::from_value(bots_doc["value"].clone()).unwrap_or_default();
        let graph = crate::messaging::bot_prompt::build_session_aliases(index_doc, snapshots);
        crate::messaging::bot_prompt::main_session_aliases(&roster, &graph)
    }

    #[test]
    fn mobile_uses_current_workspace_and_worktree_parent_without_changing_execution_paths() {
        let workspaces = json!({"value":{"tables":{"workspaces":{
            "project":{"path":"/projects/kode","sessionIds":["restored"]},
            "tree":{"path":"/worktrees/feature","sessionIds":["worktree"]},
            "broken":{"path":"/projects/other","sessionIds":["orphan"]}
        }}}});
        let index = json!({"value":{"worktreeParents":{"tree":"project","broken":"missing"}}});
        let original = vec![
            json!({"local_id":1,"dto":{"runtime":"dsh","runtime_session_id":"restored","cwd":"/deleted/kode"}}),
            json!({"local_id":2,"dto":{"runtime":"dsh","runtime_session_id":"worktree","cwd":"/worktrees/feature"}}),
            json!({"local_id":3,"dto":{"runtime":"dsh","session_uuid":"orphan","cwd":"/projects/other"}}),
            json!({"local_id":4,"dto":{"runtime":"dsh","runtime_session_id":"unassigned","cwd":"/unassigned"}}),
            json!({"local_id":5,"dto":{"runtime":"gui","runtime_session_id":"restored","cwd":"/native"}}),
        ];
        let mut mobile = original.clone();
        project_mobile_workspaces(&mut mobile, &workspaces, &index);
        for session in &mobile[..2] {
            assert_eq!(session["dto"]["cwd"], "/projects/kode");
            assert_eq!(session["dto"]["workspace_id"], "project");
        }
        assert_eq!(mobile[0]["dto"]["execution_cwd"], "/deleted/kode");
        assert_eq!(mobile[1]["dto"]["execution_cwd"], "/worktrees/feature");
        assert_eq!(mobile[2]["dto"]["cwd"], "/projects/other");
        assert_eq!(mobile[3], original[3]);
        assert_eq!(mobile[4], original[4]);
        assert_eq!(original[0]["dto"]["cwd"], "/deleted/kode");
        project_mobile_workspaces(&mut mobile, &workspaces, &index);
        assert_eq!(mobile[0]["dto"]["execution_cwd"], "/deleted/kode");
        project_mobile_workspaces(&mut mobile, &json!({"value":null}), &index);
        assert_eq!(mobile[0]["dto"]["cwd"], "/projects/kode");
    }

    #[test]
    fn archive_hides_live_and_cold_dsh_rows_and_unarchive_restores_identity() {
        let original = json!({"sessions":[
            {"id":1,"runtime":"dsh","runtime_session_id":"session-a","status":"busy"},
            {"id":2,"runtime":"dsh","runtime_session_id":"session-b","runtime_online":false},
            {"id":3,"runtime":"dsh","runtime_session_id":"session-c"},
            {"id":4,"runtime":"gui","runtime_session_id":"session-a"}
        ],"runtimes":{"dsh":true}});
        let mut visible = original.clone();
        filter_visible_runtime_sessions(
            &mut visible,
            &json!({"value":{"global":{"archivedSessionIds":["session-a","session-b"]}}}),
        );
        assert_eq!(
            visible["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["id"].as_u64().unwrap())
                .collect::<Vec<_>>(),
            vec![3, 4]
        );
        assert_eq!(visible["runtimes"], original["runtimes"]);
        let mut restored = original.clone();
        filter_visible_runtime_sessions(
            &mut restored,
            &json!({"value":{"global":{"archivedSessionIds":[]}}}),
        );
        assert_eq!(restored, original);
    }

    #[test]
    fn gallery_prefers_frames_then_raster_stills_and_skips_svg_only_art() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("gallery/fox");
        std::fs::create_dir_all(base.join("idle/01")).unwrap();
        std::fs::write(base.join("avatar.svg"), b"<svg/>").unwrap();
        std::fs::write(base.join("banner.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        let avatars = AvatarImages::new(Some(dir.path()));
        let resolve = || avatars.resolve("gallery/fox").1;
        assert!(resolve().is_none());
        for (ext, mime, bytes) in [
            ("png", "image/png", b"\x89PNG\r\n\x1a\n".as_slice()),
            ("jpg", "image/jpeg", b"\xff\xd8\xff"),
            ("JPEG", "image/jpeg", b"\xff\xd8\xff"),
            ("webp", "image/webp", b"RIFF....WEBP"),
        ] {
            let path = base.join(format!("avatar.{ext}"));
            std::fs::write(&path, bytes).unwrap();
            assert_eq!(resolve().unwrap()["mime"], mime);
            std::fs::remove_file(path).unwrap();
        }
        std::fs::write(base.join("portrait.webp"), b"RIFF....WEBP").unwrap();
        std::fs::write(base.join("idle/01/frame-01.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        assert_eq!(resolve().unwrap()["mime"], "image/png");
        std::fs::write(dir.path().join("gallery/kit.jpg"), b"\xff\xd8\xff").unwrap();
        assert_eq!(avatars.resolve("gallery/kit").1.unwrap()["mime"], "image/jpeg");
    }

    #[test]
    fn avatar_sources_reject_traversal_and_non_images() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("gallery/fox");
        std::fs::create_dir_all(&base).unwrap();
        let outside = dir.path().join("outside.png");
        std::fs::write(&outside, b"\x89PNG\r\n\x1a\n").unwrap();
        let avatars = AvatarImages::new(Some(dir.path()));
        for invalid in [
            "gallery/../outside.png", "gallery/.", "relative.png", "~/../outside.png",
            "https://example.com/a.jpg", "data:image/svg+xml;base64,PHN2Zy8+",
            "data:image/png;base64,!", dir.path().join("gallery/../outside.png").to_str().unwrap(),
        ] {
            assert!(avatars.resolve(invalid).1.is_none(), "{invalid}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, base.join("frame-01.png")).unwrap();
            assert!(avatars.resolve("gallery/fox").1.is_none());
        }
        std::fs::write(&outside, b"not an image").unwrap();
        assert!(avatars.resolve(outside.to_str().unwrap()).1.is_none());
    }

    #[test]
    fn local_avatar_cache_repairs_a_swept_file_with_unchanged_source() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("avatar.jpeg");
        let bytes = [b"\xff\xd8\xff".as_slice(), uuid::Uuid::new_v4().as_bytes()].concat();
        std::fs::write(&source, &bytes).unwrap();
        let avatars = AvatarImages::new(None);
        let resolve = || avatars.resolve(source.to_str().unwrap()).1.unwrap();
        let first = resolve();
        let id = first["id"].as_str().unwrap();
        let cached = crate::session_images::root().join(format!("{id}.jpg"));
        std::fs::remove_file(&cached).unwrap();
        assert_eq!(resolve(), first);
        assert_eq!(std::fs::read(cached).unwrap(), bytes);
    }

    #[test]
    fn projects_bot_identity_and_gallery_artwork_refs() {
        let dir = tempfile::tempdir().unwrap();
        let gallery = dir.path().join("gallery");
        let fox = gallery.join("fox");
        std::fs::create_dir_all(fox.join("idle")).unwrap();
        // Minimal valid 1x1 PNG bytes
        let png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82";
        std::fs::write(fox.join("idle/frame-01.png"), png).unwrap();
        std::fs::write(fox.join("background.png"), png).unwrap();
        std::fs::write(fox.join("banner.webp"), b"RIFF....WEBP").unwrap();
        std::fs::write(
            dir.path().join(".dsh-gallery.json"),
            r#"{"version":1,"renamed":{"gallery/old-fox":"gallery/fox"}}"#,
        )
        .unwrap();

        let bots_root = dir.path().join("bots");
        let bots_doc = json!({
            "value": {
                "root": bots_root.to_string_lossy(),
                "bots": [
                    {
                        "id": "assistant",
                        "name": "小狐狸",
                        "avatar": "gallery/old-fox",
                        "banner": "preset:blurple",
                        "tagline": "日常随行伙伴",
                        "backend_key": "claude",
                        "main_session": { "runtime": "dsh", "session_id": "s-main" }
                    }
                ],
                "adopted": { "s-adopted": "assistant" }
            }
        });
        let index_doc = json!({
            "value": {
                "presentation": {
                    "sessionAvatars": { "s-plain": "gallery/fox" },
                    "agentAvatars": { "codex": "gallery/fox" }
                }
            }
        });
        let mut snapshots = vec![
            json!({"local_id":1,"dto":{"runtime":"dsh","runtime_session_id":"s-main","backend_key":"claude","cwd":"/tmp"}}),
            json!({"local_id":2,"dto":{"runtime":"dsh","runtime_session_id":"s-adopted","backend_key":"claude","cwd":"/tmp"}}),
            json!({"local_id":3,"dto":{"runtime":"dsh","runtime_session_id":"s-sub","backend_key":"claude","cwd":bots_root.join("assistant/task").to_string_lossy()}}),
            json!({"local_id":4,"dto":{"runtime":"dsh","runtime_session_id":"s-plain","backend_key":"claude","cwd":"/work"}}),
            json!({"local_id":5,"dto":{"runtime":"gui","session_uuid":"g-1","backend_key":"codex","cwd":"/work"}}),
        ];

        let main_aliases = test_main_aliases(&bots_doc, &index_doc, &snapshots);
        project_session_identity(
            &mut snapshots,
            &bots_doc,
            &index_doc,
            &Value::Null,
            Some(dir.path()),
            &main_aliases,
        );

        assert_eq!(snapshots[0]["dto"]["bot_id"], "assistant");
        assert_eq!(snapshots[0]["dto"]["bot_name"], "小狐狸");
        assert_eq!(snapshots[0]["dto"]["bot_kind"], "main");
        assert_eq!(snapshots[0]["dto"]["bot_tagline"], "日常随行伙伴");
        assert_eq!(snapshots[0]["dto"]["banner"], "preset:blurple");
        assert_eq!(snapshots[0]["dto"]["avatar_id"], "gallery/fox");
        assert!(snapshots[0]["dto"]["avatar_image"]["id"].as_str().is_some());
        assert!(snapshots[0]["dto"]["background_image"]["id"].as_str().is_some());
        assert!(snapshots[0]["dto"]["banner_image"]["id"].as_str().is_some());
        assert_eq!(snapshots[0]["dto"]["banner_image"]["mime"], "image/webp");

        assert_eq!(snapshots[1]["dto"]["bot_id"], "assistant");
        assert_eq!(snapshots[1]["dto"]["bot_kind"], "adopted");

        assert_eq!(snapshots[2]["dto"]["bot_id"], "assistant");
        assert_eq!(snapshots[2]["dto"]["bot_kind"], "subtask");

        assert!(snapshots[3]["dto"].get("bot_id").is_none());
        assert_eq!(snapshots[3]["dto"]["avatar_id"], "gallery/fox");
        assert!(snapshots[3]["dto"]["avatar_image"]["id"].as_str().is_some());

        assert!(snapshots[4]["dto"].get("bot_id").is_none());
        assert_eq!(snapshots[4]["dto"]["avatar_id"], "gallery/fox");
    }

    #[test]
    fn stale_main_pointer_resolves_the_live_main_without_promoting_children() {
        let bots_doc = json!({"value": {
            "root": "/bots",
            "bots": [
                {"id": "fox", "name": "小狐狸", "backend_key": "claude",
                 "main_session": {"runtime": "dsh", "session_id": "s-fox-exited"}},
                {"id": "owl", "name": "猫头鹰", "backend_key": "codex",
                 "main_session": {"runtime": "gui", "session_id": "s-owl-exited"}}
            ],
            "adopted": {"s-helper": "fox", "node-b:s-remote": "fox"}
        }});
        let index_doc = json!({"value": {"native_sessions": []}});
        // Cold + live runtime rows: a stale main pointer and its live successor
        // share one native CLI thread, which is how the roster bridges them.
        let wide = vec![
            json!({"local_id": 10, "dto": {"runtime": "dsh", "runtime_session_id": "s-fox-exited",
                "session_uuid": "s-fox-exited", "native_thread_id": "thread-fox", "backend_key": "claude"}}),
            json!({"local_id": 11, "dto": {"runtime": "dsh", "runtime_session_id": "s-fox-live",
                "session_uuid": "s-fox-live", "native_thread_id": "thread-fox", "backend_key": "claude"}}),
            json!({"local_id": 20, "dto": {"runtime": "gui", "runtime_session_id": "gui:999:1",
                "session_uuid": "s-owl-exited", "native_thread_id": "thread-owl", "backend_key": "codex"}}),
            json!({"local_id": 21, "dto": {"runtime": "gui", "runtime_session_id": "gui:999:2",
                "session_uuid": "s-owl-live", "native_thread_id": "thread-owl", "backend_key": "codex"}}),
        ];
        let roster: Roster = serde_json::from_value(bots_doc["value"].clone()).unwrap();
        let graph = crate::messaging::bot_prompt::build_session_aliases(&index_doc, &wide);
        let aliases = crate::messaging::bot_prompt::main_session_aliases(&roster, &graph);
        assert!(
            aliases["fox"].contains("s-fox-live"),
            "cold rows bridge the stale pointer"
        );
        assert!(aliases["owl"].contains("s-owl-live"));

        let mut snapshots = vec![
            // The bot's real main conversation: stale pointer -> `subtask` before this fix.
            json!({"local_id": 11, "dto": {"id": 11, "runtime": "dsh", "runtime_session_id": "s-fox-live",
                "session_uuid": "s-fox-live", "native_thread_id": "thread-fox", "backend_key": "claude",
                "cwd": "/bots/fox", "status": "idle", "title": "小狐狸"}}),
            // A genuine collaboration helper (session-tree projected fields).
            json!({"local_id": 12, "dto": {"id": 12, "runtime": "dsh", "runtime_session_id": "s-helper",
                "backend_key": "tclaude", "cwd": "/work", "status": "busy",
                "parent_session_id": 11, "child_kind": "helper"}}),
            // A plain session in the bot's home folder.
            json!({"local_id": 13, "dto": {"id": 13, "runtime": "dsh", "runtime_session_id": "s-home",
                "backend_key": "claude", "cwd": "/bots/fox/task"}}),
            // Another bot, another runtime/backend, bridged by its own aliases.
            json!({"local_id": 21, "dto": {"id": 21, "runtime": "gui", "runtime_session_id": "gui:999:2",
                "session_uuid": "s-owl-live", "native_thread_id": "thread-owl", "backend_key": "codex",
                "cwd": "/bots/owl", "status": "idle"}}),
            // A dispatch child hosted on another node.
            json!({"local_id": 22, "dto": {"id": 22, "runtime": "dsh", "runtime_session_id": "node-b:s-remote",
                "backend_key": "codex", "cwd": "/work", "node_id": "node-b",
                "parent_session_id": 11, "child_kind": "subtask"}}),
            // The stale pointer itself, still published as an exited runtime row.
            json!({"local_id": 10, "dto": {"id": 10, "runtime": "dsh", "runtime_session_id": "s-fox-exited",
                "session_uuid": "s-fox-exited", "native_thread_id": "thread-fox", "backend_key": "claude",
                "cwd": "/bots/fox", "status": "exited"}}),
        ];
        project_session_identity(&mut snapshots, &bots_doc, &index_doc, &Value::Null, None, &aliases);

        assert_eq!(snapshots[0]["dto"]["bot_id"], "fox");
        assert_eq!(
            snapshots[0]["dto"]["bot_kind"], "main",
            "live main wins over the stale pointer"
        );
        assert!(snapshots[0]["dto"].get("parent_session_id").is_none());

        assert_eq!(snapshots[1]["dto"]["bot_id"], "fox");
        assert_eq!(snapshots[1]["dto"]["bot_kind"], "adopted");
        assert_eq!(
            snapshots[1]["dto"]["parent_session_id"], 11,
            "a real helper keeps its tree link"
        );
        assert_eq!(
            snapshots[1]["dto"]["child_kind"], "helper",
            "mobile still renders 协作会话 for it"
        );

        assert_eq!(snapshots[2]["dto"]["bot_kind"], "subtask");

        assert_eq!(snapshots[3]["dto"]["bot_id"], "owl");
        assert_eq!(
            snapshots[3]["dto"]["bot_kind"], "main",
            "another backend/runtime resolves independently"
        );

        assert_eq!(snapshots[4]["dto"]["bot_kind"], "adopted");
        assert_eq!(snapshots[4]["dto"]["node_id"], "node-b");
        assert_eq!(snapshots[4]["dto"]["child_kind"], "subtask");

        assert_ne!(
            snapshots[5]["dto"]["bot_kind"], "main",
            "an exited pointer is not a main conversation"
        );
    }

    #[test]
    fn exact_live_main_pointer_still_wins_over_alias_candidates() {
        let bots_doc = json!({"value": {
            "root": "/bots",
            "bots": [{"id": "fox", "name": "小狐狸", "backend_key": "claude",
                      "main_session": {"runtime": "dsh", "session_id": "s-main"}}],
            "adopted": {}
        }});
        let index_doc = json!({"value": {}});
        let mut snapshots = vec![
            json!({"local_id": 1, "dto": {"id": 1, "runtime": "dsh", "runtime_session_id": "s-main",
                "native_thread_id": "thread", "backend_key": "claude", "cwd": "/bots/fox", "status": "idle"}}),
            json!({"local_id": 2, "dto": {"id": 2, "runtime": "dsh", "runtime_session_id": "s-other",
                "native_thread_id": "thread", "backend_key": "claude", "cwd": "/work", "status": "idle"}}),
        ];
        let aliases = test_main_aliases(&bots_doc, &index_doc, &snapshots);
        project_session_identity(&mut snapshots, &bots_doc, &index_doc, &Value::Null, None, &aliases);
        assert_eq!(snapshots[0]["dto"]["bot_kind"], "main");
        assert_ne!(
            snapshots[1]["dto"]["bot_kind"], "main",
            "only one main conversation per bot"
        );
    }

    #[tokio::test]
    async fn main_alias_cache_follows_runtime_publications_and_document_revisions() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes
            .open(&dir.path().join("runtime.sqlite"))
            .unwrap();
        let bots_doc = json!({"revision": 1, "value": {"bots": [
            {"id": "fox", "name": "小狐狸", "backend_key": "claude",
             "main_session": {"runtime": "dsh", "session_id": "session-stale"}}
        ]}});
        let index_doc = json!({"revision": 0, "value": {}});
        let publish = |session_id: &str, thread: &str| {
            let input: crate::runtime::Publication = serde_json::from_value(json!({
                "runtime": "dsh", "boot_id": "boot-1",
                "sessions": [{"session_id": session_id, "dto": {
                    "runtime_session_id": session_id, "session_uuid": session_id,
                    "native_thread_id": thread, "backend_key": "claude", "status": "exited"
                }, "events": []}]
            }))
            .unwrap();
            ctx.runtimes.publish(&ctx, input).unwrap();
        };
        // The stale pointer and its live successor share one CLI thread.
        publish("session-stale", "thread-fox");
        publish("session-live", "thread-fox");
        let aliases = main_aliases_for(&ctx, &bots_doc, &index_doc);
        assert!(
            aliases["fox"].contains("session-live"),
            "cold runtime rows bridge the stale pointer"
        );
        let generation = ctx.runtimes.generation();

        // A later publication invalidates the cached alias expansion.
        publish("session-new", "thread-fox");
        assert!(ctx.runtimes.generation() > generation);
        let refreshed = main_aliases_for(&ctx, &bots_doc, &index_doc);
        assert!(refreshed["fox"].contains("session-new"));
        assert_eq!(ctx.runtimes.shared_identities().len(), 3);

        // A bots document revision is part of the cache key too.
        let changed = json!({"revision": 2, "value": {"bots": [
            {"id": "owl", "name": "猫头鹰", "backend_key": "codex",
             "main_session": {"runtime": "gui", "session_id": "session-live"}}
        ]}});
        let moved = main_aliases_for(&ctx, &changed, &index_doc);
        assert!(moved.contains_key("owl"));
        assert!(!moved.contains_key("fox"));
    }
}
