//! 单个 AI CLI backend 的接入面。
//!
//! 新 backend 实现 [`BackendProfile`] 并登记到 [`all_profiles`],token / 会话列表 /
//! meta tail / hook 用量 / CLI flag 都走这套接口。调用方不要再 `match cursor/codex`。

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use tokio::sync::mpsc;

use super::codex_title;
use super::cursor_tail;
use super::cursor_usage;
use super::jsonl_tail::{self, Backend};
use super::kimi_tail;
use super::opencode_tail;
use super::usage_scan::{self, LineScan};
use super::SessionId;
use crate::event::CoreEvent;
use crate::model_alias::sanitize_model_name;

pub(super) const MAX_JSONL_LINE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResumeStyle {
    /// `--resume <id>`
    Flag,
    /// 子命令 `resume <id>`(Codex)
    Subcommand,
    /// `--session <id>`(opencode)
    SessionFlag,
}

#[derive(Debug, Clone, Default)]
pub struct UsageBucket {
    pub input: u64,
    pub output: u64,
    pub cached: u64,
    pub total: u64,
    pub requests: u64,
}

#[derive(Debug, Clone, Default)]
pub struct UsageEvent {
    pub backend: String,
    pub model: String,
    pub timestamp_ms: Option<i64>,
    pub usage: UsageBucket,
    /// End offset of the source record: the line end in line-delimited files,
    /// the record index otherwise. The usage ledger watermarks append-only
    /// files with it.
    pub offset: u64,
    /// Native session id when the record carries one (Codex thread rows); the
    /// ledger uses it to keep a fallback record apart from the session's own
    /// rollout.
    pub session_id: Option<String>,
}

/// How a usage file grows between reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UsageMode {
    /// New records are appended after the bytes of earlier reads.
    Append,
    /// The whole file may be rewritten (ledger files, databases); only its
    /// totals per Agent and model can be compared.
    Snapshot,
}

#[derive(Debug, Clone)]
pub struct HookUsage {
    pub input: u64,
    pub output: u64,
    pub cached: u64,
    pub model: Option<String>,
    pub generation_id: Option<String>,
    pub conversation_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ListedSession {
    pub native_title: bool,
    pub session_id: String,
    pub title: Option<String>,
    pub model: Option<String>,
    pub total_tokens: Option<u64>,
    pub last_modified_secs: u64,
}

pub struct MetaTailRequest {
    pub id: SessionId,
    pub cwd: PathBuf,
    pub resume_session_id: Option<String>,
    pub injected_session_id: Option<String>,
    pub spawn_started_at: SystemTime,
    pub evt_tx: mpsc::UnboundedSender<CoreEvent>,
    pub retarget_rx: tokio::sync::watch::Receiver<Option<PathBuf>>,
}

pub trait BackendProfile: Send + Sync {
    fn kind(&self) -> Backend;
    fn usage_key(&self) -> &'static str;

    /// Backend events, rather than terminal keystrokes, own turn state.
    fn has_authoritative_turn_lifecycle(&self) -> bool {
        false
    }

    /// Decorative idle redraws must not count as agent work.
    fn has_idle_animation(&self) -> bool {
        false
    }

    fn supports_session_id_flag(&self) -> bool {
        false
    }
    fn supports_append_system_prompt(&self) -> bool {
        false
    }
    fn resume_style(&self) -> ResumeStyle {
        ResumeStyle::Flag
    }
    /// Codex:`resume <id>` 是子命令,model / permission 等 flag 必须放在它前面。
    fn flags_before_resume(&self) -> bool {
        false
    }
    /// Launch flag that adds bypass to the in-session permission cycle without
    /// enabling it, so a running session can switch to bypass natively.
    fn bypass_option_flag(&self) -> Option<&'static str> {
        None
    }
    fn usage_file_matches(&self, path: &Path) -> bool {
        path.extension().and_then(|s| s.to_str()) == Some("jsonl")
    }

    fn session_path(&self, cwd: &Path, session_id: &str) -> Option<PathBuf> {
        self.kind().session_path(cwd, session_id)
    }
    fn find_session_path(&self, cwd: &Path, session_id: &str) -> Option<PathBuf> {
        jsonl_tail::resolve_session_path(self.kind(), cwd, session_id)
    }

    fn spawn_tail(&self, req: MetaTailRequest);
    fn list_sessions(&self, cwd: &Path) -> Vec<ListedSession>;
    /// 按最近修改时间倒序、按 session_id 去重后取 `[offset, offset+limit)` 一页。
    /// 第二个返回值表示后面是否还有。默认实现全量列出再切片；jsonl 型 backend
    /// 覆盖为只解析本页文件，避免新建 tab 时把目录下所有 transcript 都读一遍。
    fn list_sessions_page(
        &self,
        cwd: &Path,
        offset: usize,
        limit: usize,
    ) -> (Vec<ListedSession>, bool) {
        let mut all = self.list_sessions(cwd);
        all.sort_by(|a, b| b.last_modified_secs.cmp(&a.last_modified_secs));
        let mut seen = std::collections::HashSet::new();
        all.retain(|s| seen.insert(s.session_id.clone()));
        let has_more = all.len() > offset.saturating_add(limit);
        (all.into_iter().skip(offset).take(limit).collect(), has_more)
    }

    fn usage_roots(&self, home: &Path) -> Vec<PathBuf>;
    fn parse_usage_file(&self, path: &Path, fallback_ms: Option<i64>) -> Vec<UsageEvent>;
    /// Same records as [`parse_usage_file`], read as a stream that reports the
    /// line hash of the file. Formats without lines return no checkpoint.
    fn scan_usage_file(
        &self,
        path: &Path,
        fallback_ms: Option<i64>,
        _checkpoint: Option<u64>,
        sink: &mut dyn FnMut(UsageEvent),
    ) -> io::Result<LineScan> {
        for event in self.parse_usage_file(path, fallback_ms) {
            sink(event);
        }
        Ok(LineScan { bytes: 0, hash: 0, checkpoint_hash: None })
    }
    /// Stable identity for the usage ledger; survives a Codex rollout being
    /// compressed in place (`.jsonl` → `.jsonl.zst`).
    fn usage_source_id(&self, path: &Path) -> String {
        usage_path_id(path)
    }
    fn usage_mode(&self, _path: &Path) -> UsageMode {
        UsageMode::Append
    }

    fn parse_hook_usage(&self, _event: &str, _doc: &Value) -> Option<HookUsage> {
        None
    }
    fn hook_resets_tokens(&self, _event: &str) -> bool {
        false
    }
    fn bind_conversation(&self, _conversation_id: &str, _tab_id: SessionId) {}
    fn tab_for_conversation(&self, _conversation_id: &str) -> Option<SessionId> {
        None
    }
}

/// History source for token-usage aggregation (CLI backends plus ACP-only agents
/// like Antigravity whose transcripts live outside PTY session tailing).
pub trait UsageSource: Send + Sync {
    fn usage_key(&self) -> &'static str;
    fn usage_roots(&self, home: &Path) -> Vec<PathBuf>;
    fn usage_file_matches(&self, path: &Path) -> bool;
    fn parse_usage_file(&self, path: &Path, fallback_ms: Option<i64>) -> Vec<UsageEvent>;
    fn scan_usage_file(
        &self,
        path: &Path,
        fallback_ms: Option<i64>,
        checkpoint: Option<u64>,
        sink: &mut dyn FnMut(UsageEvent),
    ) -> io::Result<LineScan>;
    fn usage_source_id(&self, path: &Path) -> String;
    fn usage_mode(&self, path: &Path) -> UsageMode;
}

impl<T: BackendProfile> UsageSource for T {
    fn usage_key(&self) -> &'static str {
        BackendProfile::usage_key(self)
    }
    fn usage_roots(&self, home: &Path) -> Vec<PathBuf> {
        BackendProfile::usage_roots(self, home)
    }
    fn usage_file_matches(&self, path: &Path) -> bool {
        BackendProfile::usage_file_matches(self, path)
    }
    fn parse_usage_file(&self, path: &Path, fallback_ms: Option<i64>) -> Vec<UsageEvent> {
        BackendProfile::parse_usage_file(self, path, fallback_ms)
    }
    fn scan_usage_file(
        &self,
        path: &Path,
        fallback_ms: Option<i64>,
        checkpoint: Option<u64>,
        sink: &mut dyn FnMut(UsageEvent),
    ) -> io::Result<LineScan> {
        BackendProfile::scan_usage_file(self, path, fallback_ms, checkpoint, sink)
    }
    fn usage_source_id(&self, path: &Path) -> String {
        BackendProfile::usage_source_id(self, path)
    }
    fn usage_mode(&self, path: &Path) -> UsageMode {
        BackendProfile::usage_mode(self, path)
    }
}

pub fn profile(kind: Backend) -> &'static dyn BackendProfile {
    match kind {
        Backend::Codebuddy => &CodebuddyProfile,
        Backend::Claude => &CLAUDE_PROFILE,
        Backend::Tclaude => &TCLAUDE_PROFILE,
        Backend::Codex => &CODEX_PROFILE,
        Backend::Tcodex => &TCODEX_PROFILE,
        Backend::Cursor => &CursorProfile,
        Backend::Opencode => &OpencodeProfile,
        Backend::Kimi => &KimiProfile,
    }
}

pub fn profile_for_key(key: &str) -> Option<&'static dyn BackendProfile> {
    Backend::from_backend_key(key).map(profile)
}

pub fn all_profiles() -> &'static [&'static dyn BackendProfile] {
    static PROFILES: &[&dyn BackendProfile] = &[
        &CodebuddyProfile,
        &CLAUDE_PROFILE,
        &TCLAUDE_PROFILE,
        &CODEX_PROFILE,
        &TCODEX_PROFILE,
        &CursorProfile,
        &OpencodeProfile,
        &KimiProfile,
    ];
    PROFILES
}

pub fn usage_sources() -> &'static [&'static dyn UsageSource] {
    static SOURCES: &[&dyn UsageSource] = &[
        &CodebuddyProfile,
        &CLAUDE_PROFILE,
        &TCLAUDE_PROFILE,
        &CODEX_PROFILE,
        &TCODEX_PROFILE,
        &CursorProfile,
        &OpencodeProfile,
        &KimiProfile,
        &AntigravityUsage,
        &extra_usage::GeminiUsage,
        &extra_usage::PiUsage,
        &extra_usage::DroidUsage,
        &extra_usage::KodeUsageLedger,
    ];
    SOURCES
}

pub fn hook_usage(event: &str, doc: &Value) -> Option<HookUsage> {
    all_profiles()
        .iter()
        .find_map(|profile| profile.parse_hook_usage(event, doc))
}

pub fn hook_resets_tokens(event: &str) -> bool {
    all_profiles()
        .iter()
        .any(|profile| profile.hook_resets_tokens(event))
}

pub fn tab_for_hook_conversation(conversation_id: &str) -> Option<SessionId> {
    all_profiles()
        .iter()
        .find_map(|profile| profile.tab_for_conversation(conversation_id))
}

pub fn bind_hook_conversation(conversation_id: &str, tab_id: SessionId) {
    for profile in all_profiles() {
        profile.bind_conversation(conversation_id, tab_id);
    }
}

struct CodebuddyProfile;
struct ClaudeProfile(Backend);
static CLAUDE_PROFILE: ClaudeProfile = ClaudeProfile(Backend::Claude);
static TCLAUDE_PROFILE: ClaudeProfile = ClaudeProfile(Backend::Tclaude);
struct CodexProfile(Backend);
static CODEX_PROFILE: CodexProfile = CodexProfile(Backend::Codex);
static TCODEX_PROFILE: CodexProfile = CodexProfile(Backend::Tcodex);
struct CursorProfile;
struct OpencodeProfile;
struct KimiProfile;
struct AntigravityUsage;

// Keep native history and both DSH isolation locations (agent-session-isolation.js).
fn with_isolated_usage(
    mut roots: Vec<PathBuf>,
    isolated: PathBuf,
    env: &str,
    suffix: &str,
) -> Vec<PathBuf> {
    for root in extra_usage::roots(isolated.join(suffix), env, suffix) {
        if !roots.contains(&root) {
            roots.push(root);
        }
    }
    roots
}
#[path = "extra_usage.rs"]
mod extra_usage;

const OVERLAY_KIND_FILE: &str = ".kode-overlay-kind";
const MAX_OVERLAY_KIND_BYTES: usize = 64;

fn usage_directory(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir())
}

fn overlay_kind_matches(entry_path: &Path, target: &str) -> bool {
    let marker = entry_path.join(OVERLAY_KIND_FILE);
    if !fs::symlink_metadata(&marker).is_ok_and(|meta| meta.is_file()) {
        return false;
    }
    let Ok(file) = File::open(&marker) else {
        return false;
    };
    let mut buf = Vec::with_capacity(MAX_OVERLAY_KIND_BYTES + 1);
    if file
        .take((MAX_OVERLAY_KIND_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .is_err()
        || buf.len() > MAX_OVERLAY_KIND_BYTES
    {
        return false;
    }
    std::str::from_utf8(&buf).is_ok_and(|kind| kind.trim() == target)
}

/// Add each bot slot's concrete history roots so the usage walk starts at
/// the same depth as it does for native history.
pub fn append_bot_runtime_roots(
    roots: &mut Vec<PathBuf>,
    home: &Path,
    target: &str,
    suffixes: &[&str],
) {
    use std::path::Component;

    let mut components = Path::new(target).components();
    if !matches!(components.next(), Some(Component::Normal(_))) || components.next().is_some() {
        return;
    }
    // Checking just the leaf would still traverse a symlink in its parents.
    let kode = home.join(".kode");
    let base = kode.join("bots-runtime");
    if !usage_directory(&kode) || !usage_directory(&base) {
        return;
    }
    let Ok(bots) = fs::read_dir(base) else {
        return;
    };
    let mut overlay_roots = Vec::new();
    for bot in bots.flatten() {
        if !bot.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        for slot in ["main", "child"] {
            let slot = bot.path().join(slot);
            if !usage_directory(&slot) {
                continue;
            }
            let Ok(entries) = fs::read_dir(&slot) else {
                continue;
            };
            for entry in entries.flatten() {
                let entry_path = entry.path();
                if !usage_directory(&entry_path) {
                    continue;
                }
                let matches_target = match entry_path.file_name().and_then(|s| s.to_str()) {
                    Some(name) if name == target => true,
                    Some(name) if name.starts_with("directory-") => {
                        overlay_kind_matches(&entry_path, target)
                    }
                    _ => false,
                };
                if !matches_target {
                    continue;
                }
                'suffix: for suffix in suffixes {
                    let mut path = entry_path.clone();
                    let mut components = Path::new(suffix).components();
                    let Some(Component::Normal(leaf)) = components.next_back() else {
                        continue;
                    };
                    for component in components {
                        let Component::Normal(name) = component else {
                            continue 'suffix;
                        };
                        path.push(name);
                        if !usage_directory(&path) {
                            continue 'suffix;
                        }
                    }
                    path.push(leaf);
                    if fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_dir() || meta.is_file())
                    {
                        overlay_roots.push(path);
                    }
                }
            }
        }
    }
    // Directory order is unspecified, but the inventory cache keys on this list.
    overlay_roots.sort_unstable();
    let mut seen: HashSet<_> = roots.iter().cloned().collect();
    roots.extend(
        overlay_roots
            .into_iter()
            .filter(|path| seen.insert(path.clone())),
    );
}

impl BackendProfile for CodebuddyProfile {
    fn kind(&self) -> Backend {
        Backend::Codebuddy
    }
    fn usage_key(&self) -> &'static str {
        "codebuddy"
    }
    fn supports_session_id_flag(&self) -> bool {
        true
    }
    fn supports_append_system_prompt(&self) -> bool {
        true
    }
    fn spawn_tail(&self, req: MetaTailRequest) {
        spawn_sid_jsonl_tail(self, req);
    }
    fn list_sessions(&self, cwd: &Path) -> Vec<ListedSession> {
        list_slug_jsonl_sessions(self, cwd)
    }
    fn list_sessions_page(
        &self,
        cwd: &Path,
        offset: usize,
        limit: usize,
    ) -> (Vec<ListedSession>, bool) {
        let (page, has_more) = page_candidates(slug_jsonl_candidates(self, cwd), offset, limit);
        (
            page.into_iter().map(|c| c.into_listed(None)).collect(),
            has_more,
        )
    }
    fn usage_roots(&self, home: &Path) -> Vec<PathBuf> {
        let mut roots = with_isolated_usage(
            extra_usage::roots(home.join(".codebuddy/projects"), "CODEBUDDY_CONFIG_DIR", "projects"),
            home.join(".kode/codebuddy-home"), "KODE_CODEBUDDY_HOME", "projects",
        );
        append_bot_runtime_roots(&mut roots, home, BackendProfile::usage_key(self), &["projects"]);
        roots
    }
    fn parse_usage_file(&self, path: &Path, fallback_ms: Option<i64>) -> Vec<UsageEvent> {
        collect_events(|sink| BackendProfile::scan_usage_file(self, path, fallback_ms, None, sink))
    }
    fn scan_usage_file(
        &self,
        path: &Path,
        fallback_ms: Option<i64>,
        checkpoint: Option<u64>,
        sink: &mut dyn FnMut(UsageEvent),
    ) -> io::Result<LineScan> {
        scan_request_file(path, BackendProfile::usage_key(self), fallback_ms, checkpoint, parse_codebuddy_request, sink)
    }
}

impl BackendProfile for ClaudeProfile {
    fn has_idle_animation(&self) -> bool {
        true
    }
    fn bypass_option_flag(&self) -> Option<&'static str> {
        Some("--allow-dangerously-skip-permissions")
    }
    fn kind(&self) -> Backend {
        self.0
    }
    fn usage_key(&self) -> &'static str {
        if self.0 == Backend::Tclaude {
            "tclaude"
        } else {
            "claude"
        }
    }
    fn supports_session_id_flag(&self) -> bool {
        true
    }
    fn supports_append_system_prompt(&self) -> bool {
        true
    }
    fn spawn_tail(&self, req: MetaTailRequest) {
        spawn_sid_jsonl_tail(self, req);
    }
    fn list_sessions(&self, cwd: &Path) -> Vec<ListedSession> {
        list_slug_jsonl_sessions(self, cwd)
    }
    fn list_sessions_page(
        &self,
        cwd: &Path,
        offset: usize,
        limit: usize,
    ) -> (Vec<ListedSession>, bool) {
        let (page, has_more) = page_candidates(slug_jsonl_candidates(self, cwd), offset, limit);
        (
            page.into_iter().map(|c| c.into_listed(None)).collect(),
            has_more,
        )
    }
    fn usage_roots(&self, home: &Path) -> Vec<PathBuf> {
        let mut roots = if self.0 == Backend::Tclaude {
            vec![home.join(".tclaude/projects")]
        } else {
            with_isolated_usage(
                extra_usage::roots(home.join(".claude/projects"), "CLAUDE_CONFIG_DIR", "projects"),
                home.join(".kode/claude-home"), "KODE_CLAUDE_HOME", "projects",
            )
        };
        append_bot_runtime_roots(&mut roots, home, BackendProfile::usage_key(self), &["projects"]);
        roots
    }
    fn parse_usage_file(&self, path: &Path, fallback_ms: Option<i64>) -> Vec<UsageEvent> {
        collect_events(|sink| BackendProfile::scan_usage_file(self, path, fallback_ms, None, sink))
    }
    fn scan_usage_file(
        &self,
        path: &Path,
        fallback_ms: Option<i64>,
        checkpoint: Option<u64>,
        sink: &mut dyn FnMut(UsageEvent),
    ) -> io::Result<LineScan> {
        scan_request_file(path, BackendProfile::usage_key(self), fallback_ms, checkpoint, parse_claude_request, sink)
    }
}

impl BackendProfile for CodexProfile {
    fn has_authoritative_turn_lifecycle(&self) -> bool {
        true
    }
    fn has_idle_animation(&self) -> bool {
        true
    }
    fn kind(&self) -> Backend {
        self.0
    }
    fn usage_key(&self) -> &'static str {
        if self.0 == Backend::Tcodex {
            "tcodex"
        } else {
            "codex"
        }
    }
    fn resume_style(&self) -> ResumeStyle {
        ResumeStyle::Subcommand
    }
    fn flags_before_resume(&self) -> bool {
        true
    }
    fn spawn_tail(&self, req: MetaTailRequest) {
        if let Some(path) = req
            .resume_session_id
            .as_deref()
            .and_then(|sid| jsonl_tail::find_codex_session_by_id(self.0, sid))
        {
            jsonl_tail::spawn_with_replay_policy(
                req.id,
                self.0,
                path,
                req.evt_tx,
                Some(req.retarget_rx),
                true,
            );
        } else {
            jsonl_tail::spawn_waiting_for_binding_with_replay_policy(
                req.id,
                self.0,
                req.evt_tx,
                Some(req.retarget_rx),
                req.resume_session_id.is_some(),
            );
        }
    }
    fn list_sessions(&self, cwd: &Path) -> Vec<ListedSession> {
        let Some(home) = jsonl_tail::codex_home(self.0) else {
            return Vec::new();
        };
        if let Some((sessions, _)) =
            codex_sessions_from_db(&home.join("state_5.sqlite"), cwd, 0, usize::MAX)
        {
            return sessions;
        }
        let names = codex_title::thread_names(&home.join("state_5.sqlite"));
        let mut candidates = Vec::new();
        collect_codex_candidates(&home.join("sessions"), cwd, &mut candidates);
        candidates
            .into_iter()
            .map(|c| {
                let title = names.get(&c.session_id).cloned();
                c.into_listed(title)
            })
            .collect()
    }
    fn list_sessions_page(
        &self,
        cwd: &Path,
        offset: usize,
        limit: usize,
    ) -> (Vec<ListedSession>, bool) {
        let Some(home) = jsonl_tail::codex_home(self.0) else {
            return (Vec::new(), false);
        };
        if let Some(page) =
            codex_sessions_from_db(&home.join("state_5.sqlite"), cwd, offset, limit)
        {
            return page;
        }
        let mut candidates = Vec::new();
        collect_codex_candidates(&home.join("sessions"), cwd, &mut candidates);
        let (page, has_more) = page_candidates(candidates, offset, limit);
        if page.is_empty() {
            return (Vec::new(), has_more);
        }
        let names = codex_title::thread_names(&home.join("state_5.sqlite"));
        let page = page
            .into_iter()
            .map(|c| {
                let title = names.get(&c.session_id).cloned();
                c.into_listed(title)
            })
            .collect();
        (page, has_more)
    }
    fn usage_roots(&self, home: &Path) -> Vec<PathBuf> {
        let codex_home = if self.0 == Backend::Codex {
            std::env::var_os("CODEX_HOME")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| self.0.codex_home(home))
        } else {
            self.0.codex_home(home)
        };
        // Archived threads keep their usage, and the thread index covers
        // threads whose rollout file is gone.
        let suffixes = ["sessions", "archived_sessions", CODEX_STATE_DB];
        let roots = suffixes.iter().map(|suffix| codex_home.join(suffix)).collect();
        let mut roots = if self.0 == Backend::Codex {
            with_isolated_usage(roots, home.join(".kode/codex-home"), "KODE_CODEX_HOME", "sessions")
        } else {
            roots
        };
        append_bot_runtime_roots(&mut roots, home, BackendProfile::usage_key(self), &suffixes);
        roots
    }
    fn usage_file_matches(&self, path: &Path) -> bool {
        matches!(path.file_name().and_then(|s| s.to_str()), Some(name) if name == CODEX_STATE_DB || is_codex_rollout(name))
    }
    fn parse_usage_file(&self, path: &Path, fallback_ms: Option<i64>) -> Vec<UsageEvent> {
        collect_events(|sink| BackendProfile::scan_usage_file(self, path, fallback_ms, None, sink))
    }
    fn scan_usage_file(
        &self,
        path: &Path,
        fallback_ms: Option<i64>,
        checkpoint: Option<u64>,
        sink: &mut dyn FnMut(UsageEvent),
    ) -> io::Result<LineScan> {
        let key = BackendProfile::usage_key(self);
        if BackendProfile::usage_mode(self, path) == UsageMode::Snapshot {
            for event in codex_state_events(path, key) {
                sink(event);
            }
            return Ok(LineScan { bytes: 0, hash: 0, checkpoint_hash: None });
        }
        scan_codex_rollout(usage_scan::open(path)?, key, fallback_ms, checkpoint, sink)
    }
    fn usage_source_id(&self, path: &Path) -> String {
        codex_rollout_id(path).unwrap_or_else(|| usage_path_id(path))
    }
    fn usage_mode(&self, path: &Path) -> UsageMode {
        if path.file_name().and_then(|s| s.to_str()) == Some(CODEX_STATE_DB) {
            UsageMode::Snapshot
        } else {
            UsageMode::Append
        }
    }
}

fn codex_sessions_from_db(
    db_path: &Path,
    cwd: &Path,
    offset: usize,
    limit: usize,
) -> Option<(Vec<ListedSession>, bool)> {
    let rows = codex_title::thread_rows(db_path)?;
    let sessions: Vec<_> = rows
        .into_iter()
        .filter(|row| row.rollout_path.is_file() && same_session_path(&row.cwd, cwd))
        .map(|row| ListedSession {
            native_title: row.name.as_deref().is_some_and(|s| !s.trim().is_empty()),
            session_id: row.id,
            title: row
                .name
                .filter(|value| !value.trim().is_empty())
                .or_else(|| (!row.title.trim().is_empty()).then_some(row.title))
                .or_else(|| {
                    row.first_user_message
                        .filter(|value| !value.trim().is_empty())
                }),
            model: row.model.filter(|value| !value.trim().is_empty()),
            total_tokens: (row.tokens_used > 0).then_some(row.tokens_used),
            last_modified_secs: row.updated_at,
        })
        .collect();
    let has_more = sessions.len() > offset.saturating_add(limit);
    Some((
        sessions.into_iter().skip(offset).take(limit).collect(),
        has_more,
    ))
}

fn same_session_path(left: &Path, right: &Path) -> bool {
    let left = dunce::simplified(left).to_string_lossy().replace('/', "\\");
    let right = dunce::simplified(right).to_string_lossy().replace('/', "\\");
    #[cfg(windows)]
    {
        left.eq_ignore_ascii_case(&right)
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

/// Ledger key of a usage file that is named by its path. Windows reaches one
/// file under several spellings (`\` or `/`, a `\\?\` prefix, letter case);
/// the key must not depend on which one the caller used.
pub fn usage_path_id(path: &Path) -> String {
    #[cfg(windows)]
    {
        dunce::simplified(path)
            .to_string_lossy()
            .replace('\\', "/")
            .to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        path.to_string_lossy().into_owned()
    }
}

impl BackendProfile for CursorProfile {
    fn kind(&self) -> Backend {
        Backend::Cursor
    }
    fn usage_key(&self) -> &'static str {
        "cursor"
    }
    fn spawn_tail(&self, req: MetaTailRequest) {
        if let Some(path) = req
            .resume_session_id
            .as_deref()
            .and_then(cursor_tail::find_cursor_session_by_id)
        {
            cursor_tail::spawn(req.id, path, req.evt_tx, Some(req.retarget_rx));
        } else {
            cursor_tail::spawn_latest(
                req.id,
                req.cwd,
                req.spawn_started_at,
                req.evt_tx,
                Some(req.retarget_rx),
            );
        }
    }
    fn list_sessions(&self, cwd: &Path) -> Vec<ListedSession> {
        cursor_tail::list_cursor_chats(cwd)
            .into_iter()
            .map(|chat| ListedSession {
                native_title: chat.native_title,
                session_id: chat.session_id,
                title: chat.title,
                model: None,
                total_tokens: None,
                last_modified_secs: chat
                    .last_modified
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0),
            })
            .collect()
    }
    fn usage_roots(&self, home: &Path) -> Vec<PathBuf> {
        let root = home.join(".kode/usage");
        let cloud = root.join(cursor_usage::CLOUD_FILE);
        if cursor_usage::regular_file(&cloud) {
            vec![cloud]
        } else {
            vec![root.join(cursor_usage::HOOK_FILE)]
        }
    }
    fn usage_file_matches(&self, path: &Path) -> bool {
        matches!(
            path.file_name().and_then(|s| s.to_str()),
            Some(cursor_usage::HOOK_FILE | cursor_usage::CLOUD_FILE)
        )
    }
    fn parse_usage_file(&self, path: &Path, fallback_ms: Option<i64>) -> Vec<UsageEvent> {
        collect_events(|sink| BackendProfile::scan_usage_file(self, path, fallback_ms, None, sink))
    }
    fn scan_usage_file(
        &self,
        path: &Path,
        fallback_ms: Option<i64>,
        checkpoint: Option<u64>,
        sink: &mut dyn FnMut(UsageEvent),
    ) -> io::Result<LineScan> {
        if path.file_name().and_then(|name| name.to_str()) == Some(cursor_usage::CLOUD_FILE) {
            cursor_usage::combined_scan(path, checkpoint, sink)
        } else {
            cursor_file_events(usage_scan::open(path)?, fallback_ms, checkpoint, sink)
        }
    }
    // Billing rows replace the hook rows they reconcile, so the reconciled
    // view only grows in its totals, never as a byte prefix.
    fn usage_mode(&self, _path: &Path) -> UsageMode {
        UsageMode::Snapshot
    }
    fn parse_hook_usage(&self, event: &str, doc: &Value) -> Option<HookUsage> {
        if !matches!(event, "afterAgentResponse" | "stop" | "Stop") {
            return None;
        }
        let input = json_u64(doc, "input_tokens");
        let output = json_u64(doc, "output_tokens");
        let cached = json_u64(doc, "cache_read_tokens");
        if input == 0 && output == 0 && cached == 0 {
            return None;
        }
        Some(HookUsage {
            input,
            output,
            cached,
            model: doc
                .get("model")
                .and_then(Value::as_str)
                .map(sanitize_model_name)
                .filter(|model| !model.is_empty()),
            generation_id: doc
                .get("generation_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            conversation_id: doc
                .get("conversation_id")
                .or_else(|| doc.get("session_uuid"))
                .and_then(Value::as_str)
                .map(str::to_string),
        })
    }
    fn hook_resets_tokens(&self, event: &str) -> bool {
        matches!(event, "sessionStart")
    }
    fn bind_conversation(&self, conversation_id: &str, tab_id: SessionId) {
        cursor_tail::bind_cursor_conversation(conversation_id, tab_id);
    }
    fn tab_for_conversation(&self, conversation_id: &str) -> Option<SessionId> {
        cursor_tail::tab_for_cursor_conversation(conversation_id)
    }
}

impl BackendProfile for OpencodeProfile {
    fn kind(&self) -> Backend {
        Backend::Opencode
    }
    fn usage_key(&self) -> &'static str {
        "opencode"
    }
    fn resume_style(&self) -> ResumeStyle {
        ResumeStyle::SessionFlag
    }
    fn find_session_path(&self, _cwd: &Path, _session_id: &str) -> Option<PathBuf> {
        None
    }
    fn spawn_tail(&self, req: MetaTailRequest) {
        opencode_tail::spawn(
            req.id,
            req.cwd,
            req.resume_session_id,
            req.spawn_started_at,
            req.evt_tx,
        );
    }
    fn list_sessions(&self, cwd: &Path) -> Vec<ListedSession> {
        let Some(db) = opencode_tail::db_path() else {
            return Vec::new();
        };
        opencode_tail::list_sessions(&db, cwd)
            .into_iter()
            .map(|s| ListedSession {
                native_title: s.title.is_some(),
                total_tokens: Some(s.total_tokens()).filter(|t| *t > 0),
                session_id: s.session_id,
                title: s.title,
                model: s.model,
                last_modified_secs: (s.updated_ms.max(0) / 1000) as u64,
            })
            .collect()
    }
    fn usage_file_matches(&self, path: &Path) -> bool {
        path.file_name().and_then(|s| s.to_str()) == Some("opencode.db")
    }
    fn usage_roots(&self, home: &Path) -> Vec<PathBuf> {
        vec![opencode_tail::db_path_in(home)]
    }
    fn parse_usage_file(&self, path: &Path, fallback_ms: Option<i64>) -> Vec<UsageEvent> {
        extra_usage::opencode(path, fallback_ms)
    }
    // Rows can be rewritten and a session row is a cumulative counter.
    fn usage_mode(&self, _path: &Path) -> UsageMode {
        UsageMode::Snapshot
    }
}

impl BackendProfile for KimiProfile {
    fn kind(&self) -> Backend {
        Backend::Kimi
    }
    fn usage_key(&self) -> &'static str {
        "kimi"
    }
    fn resume_style(&self) -> ResumeStyle {
        ResumeStyle::SessionFlag
    }
    fn find_session_path(&self, _cwd: &Path, _session_id: &str) -> Option<PathBuf> {
        None
    }
    fn usage_file_matches(&self, path: &Path) -> bool {
        path.file_name().and_then(|s| s.to_str()) == Some("wire.jsonl")
    }
    fn spawn_tail(&self, req: MetaTailRequest) {
        kimi_tail::spawn(
            req.id,
            req.cwd,
            req.resume_session_id,
            req.spawn_started_at,
            req.evt_tx,
        );
    }
    fn list_sessions(&self, cwd: &Path) -> Vec<ListedSession> {
        let (all, _) = self.list_sessions_page(cwd, 0, usize::MAX);
        all
    }
    /// state.json 已按更新时间排好序,只对本页会话读 wire.jsonl 拿 model / tokens。
    fn list_sessions_page(
        &self,
        cwd: &Path,
        offset: usize,
        limit: usize,
    ) -> (Vec<ListedSession>, bool) {
        let Some(home) = kimi_tail::kimi_home() else {
            return (Vec::new(), false);
        };
        let all = kimi_tail::list_sessions(&home, cwd);
        let has_more = all.len() > offset.saturating_add(limit);
        let page = all
            .into_iter()
            .skip(offset)
            .take(limit)
            .map(|s| {
                let stats = kimi_tail::read_wire_stats(&s.wire);
                ListedSession {
                    native_title: s.title.is_some(),
                    total_tokens: Some(stats.total_tokens()).filter(|t| *t > 0),
                    model: stats.model,
                    session_id: s.session_id,
                    title: s.title,
                    last_modified_secs: (s.updated_ms.max(0) / 1000) as u64,
                }
            })
            .collect();
        (page, has_more)
    }
    fn usage_roots(&self, home: &Path) -> Vec<PathBuf> {
        vec![kimi_tail::kimi_home_in(home).join("sessions")]
    }
    fn parse_usage_file(&self, path: &Path, fallback_ms: Option<i64>) -> Vec<UsageEvent> {
        collect_events(|sink| BackendProfile::scan_usage_file(self, path, fallback_ms, None, sink))
    }
    fn scan_usage_file(
        &self,
        path: &Path,
        fallback_ms: Option<i64>,
        checkpoint: Option<u64>,
        sink: &mut dyn FnMut(UsageEvent),
    ) -> io::Result<LineScan> {
        kimi_events(usage_scan::open(path)?, BackendProfile::usage_key(self), fallback_ms, checkpoint, sink)
    }
}

fn kimi_events(
    reader: impl Read,
    backend: &str,
    fallback_ms: Option<i64>,
    checkpoint: Option<u64>,
    sink: &mut dyn FnMut(UsageEvent),
) -> io::Result<LineScan> {
    usage_scan::feed_lines(reader, checkpoint, &mut |line, offset| {
        let Ok(text) = std::str::from_utf8(line) else {
            return;
        };
        if !text.contains("\"usage.record\"") {
            return;
        }
        let Ok(record) = serde_json::from_str::<Value>(text) else {
            return;
        };
        if record.get("type").and_then(Value::as_str) != Some("usage.record") {
            return;
        }
        let mut stats = kimi_tail::WireStats::default();
        stats.apply_record(&record);
        let Some(model) = record.get("model").and_then(Value::as_str).map(|model| model.trim().to_string()) else {
            return;
        };
        sink(UsageEvent {
            backend: backend.to_string(),
            model,
            timestamp_ms: record.get("time").and_then(Value::as_i64).or(fallback_ms),
            usage: UsageBucket {
                input: stats.input_tokens,
                output: stats.output_tokens,
                cached: stats.cached_tokens,
                total: stats.total_tokens(),
                requests: 1,
            },
            offset,
            session_id: None,
        });
    })
}

impl UsageSource for AntigravityUsage {
    fn usage_key(&self) -> &'static str {
        "antigravity"
    }

    fn usage_roots(&self, home: &Path) -> Vec<PathBuf> {
        let mut roots = Vec::new();
        if let Some(custom) = std::env::var_os("ANTIGRAVITY_CLI_HOME").filter(|v| !v.is_empty()) {
            roots.push(PathBuf::from(custom).join("brain"));
        }
        for candidate in [
            home.join(".gemini/antigravity-cli/brain"),
            home.join(".gemini/antigravity/brain"),
        ] {
            if !roots.contains(&candidate) {
                roots.push(candidate);
            }
        }
        let mut roots = with_isolated_usage(
            roots, home.join(".gemini/kode-antigravity"), "KODE_ANTIGRAVITY_HOME", "brain",
        );
        append_bot_runtime_roots(
            &mut roots,
            home,
            self.usage_key(),
            &[".gemini/antigravity-cli/brain", ".gemini/antigravity/brain"],
        );
        roots
    }

    fn usage_file_matches(&self, path: &Path) -> bool {
        // Only count `transcript.jsonl`; `transcript_full.jsonl` duplicates the same turns.
        path.file_name().and_then(|s| s.to_str()) == Some("transcript.jsonl")
    }

    fn parse_usage_file(&self, path: &Path, fallback_ms: Option<i64>) -> Vec<UsageEvent> {
        collect_events(|sink| self.scan_usage_file( path, fallback_ms, None, sink))
    }
    fn scan_usage_file(
        &self,
        path: &Path,
        fallback_ms: Option<i64>,
        checkpoint: Option<u64>,
        sink: &mut dyn FnMut(UsageEvent),
    ) -> io::Result<LineScan> {
        let mut last_model: Option<String> = None;
        usage_scan::feed_json_lines(usage_scan::open(path)?, checkpoint, &mut |value, offset| {
            if let Some(raw) = value.get("model").and_then(Value::as_str) {
                let cleaned = clean_model(raw);
                if !cleaned.is_empty() {
                    last_model = Some(cleaned);
                }
            }
            if value.get("input_tokens").is_none()
                && value.get("output_tokens").is_none()
                && value.get("cache_read_tokens").is_none()
            {
                return;
            }
            let cached = json_u64(value, "cache_read_tokens");
            let fresh_input = json_u64(value, "input_tokens");
            let input = fresh_input.saturating_add(cached);
            let output = json_u64(value, "output_tokens");
            let total = input.saturating_add(output);
            if total == 0 {
                return;
            }
            let model = value
                .get("model")
                .and_then(Value::as_str)
                .map(clean_model)
                .filter(|m| !m.is_empty())
                .or_else(|| last_model.clone())
                .unwrap_or_else(|| "antigravity".to_string());
            sink(UsageEvent {
                backend: self.usage_key().to_string(),
                model,
                timestamp_ms: event_timestamp_ms(value).or(fallback_ms),
                usage: UsageBucket {
                    input,
                    output,
                    cached,
                    total,
                    requests: 1,
                },
                offset,
                session_id: None,
            });
        })
    }
    fn usage_source_id(&self, path: &Path) -> String {
        usage_path_id(path)
    }
    fn usage_mode(&self, _path: &Path) -> UsageMode {
        UsageMode::Append
    }
}

fn spawn_sid_jsonl_tail(profile: &dyn BackendProfile, req: MetaTailRequest) {
    let Some(sid) = req
        .injected_session_id
        .as_deref()
        .or(req.resume_session_id.as_deref())
    else {
        return;
    };
    let path = if req.resume_session_id.is_some() {
        profile.find_session_path(&req.cwd, sid)
    } else {
        profile.session_path(&req.cwd, sid)
    };
    let Some(path) = path else {
        return;
    };
    jsonl_tail::spawn_with_replay_policy(
        req.id,
        profile.kind(),
        path,
        req.evt_tx,
        Some(req.retarget_rx),
        req.resume_session_id.is_some(),
    );
}

/// 列 session 时的廉价候选：只读目录项与 mtime（Codex 额外读首行 session_meta），
/// 不解析 transcript。真正的 title/model/tokens 由 [`SessionCandidate::into_listed`]
/// 按需解析。
struct SessionCandidate {
    session_id: String,
    path: PathBuf,
    last_modified_secs: u64,
}

impl SessionCandidate {
    fn into_listed(self, title_override: Option<String>) -> ListedSession {
        let snap = transcript_snapshot(&self.path);
        ListedSession {
            session_id: self.session_id,
            native_title: title_override.is_some() || snap.native_title,
            title: title_override.or(snap.title),
            model: snap.model,
            total_tokens: snap.total_tokens,
            last_modified_secs: self.last_modified_secs,
        }
    }
}

/// 最近修改优先，同一 session_id 只保留最新的一份（Codex resume 会产生多个 rollout），
/// 再切出一页。
fn page_candidates(
    mut candidates: Vec<SessionCandidate>,
    offset: usize,
    limit: usize,
) -> (Vec<SessionCandidate>, bool) {
    candidates.sort_by(|a, b| b.last_modified_secs.cmp(&a.last_modified_secs));
    let mut seen = std::collections::HashSet::new();
    candidates.retain(|c| seen.insert(c.session_id.clone()));
    let has_more = candidates.len() > offset.saturating_add(limit);
    (
        candidates.into_iter().skip(offset).take(limit).collect(),
        has_more,
    )
}

fn list_slug_jsonl_sessions(profile: &dyn BackendProfile, cwd: &Path) -> Vec<ListedSession> {
    slug_jsonl_candidates(profile, cwd)
        .into_iter()
        .map(|c| c.into_listed(None))
        .collect()
}

fn slug_jsonl_candidates(profile: &dyn BackendProfile, cwd: &Path) -> Vec<SessionCandidate> {
    let Some(probe) = profile.session_path(cwd, "__probe__") else {
        return Vec::new();
    };
    let Some(dir) = probe.parent() else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("jsonl") {
            continue;
        }
        let Some(session_id) = path.file_stem().and_then(|s| s.to_str()).map(String::from) else {
            continue;
        };
        if session_id.is_empty() {
            continue;
        }
        let last_modified_secs = modified_secs(&path);
        out.push(SessionCandidate {
            session_id,
            path,
            last_modified_secs,
        });
    }
    out
}

fn collect_codex_candidates(dir: &Path, cwd: &Path, out: &mut Vec<SessionCandidate>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() {
            collect_codex_candidates(&path, cwd, out);
            continue;
        }
        if path.extension().and_then(|s| s.to_str()) != Some("jsonl") {
            continue;
        }
        let Some((session_id, session_cwd)) = jsonl_tail::codex_session_cwd(&path) else {
            continue;
        };
        if session_cwd != cwd {
            continue;
        }
        let last_modified_secs = modified_secs(&path);
        out.push(SessionCandidate {
            session_id,
            path,
            last_modified_secs,
        });
    }
}

#[derive(Debug, Clone, Default)]
pub struct TranscriptSnapshot {
    pub native_title: bool,
    pub title: Option<String>,
    pub model: Option<String>,
    pub total_tokens: Option<u64>,
}

pub fn transcript_snapshot(path: &Path) -> TranscriptSnapshot {
    if path.file_name().and_then(|s| s.to_str()) == Some("meta.json") {
        let meta = cursor_tail::read_cursor_meta_file(path);
        return TranscriptSnapshot {
            native_title: meta.as_ref().is_some_and(|m| m.native_title),
            title: meta.and_then(|m| m.title),
            ..TranscriptSnapshot::default()
        };
    }
    let Ok(file) = File::open(path) else {
        return TranscriptSnapshot::default();
    };
    let mut title = None;
    let mut title_is_custom = false;
    let mut model = None;
    let mut total_tokens = 0_u64;
    let mut saw_tokens = false;
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        if let Some((t, custom)) = extract_title_from_line(&line) {
            if custom || !title_is_custom {
                title = Some(t);
                title_is_custom = custom;
            }
        } else if title.is_none() {
            title = extract_user_title_from_line(&line).or_else(|| extract_codex_user_title(&line));
        }
        let Ok(v) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if let Some(found) = extract_model_from_value(&v) {
            model = Some(found);
        }
        if let Some(t) = v
            .get("providerData")
            .and_then(|pd| pd.get("usage"))
            .and_then(|u| u.get("totalTokens"))
            .and_then(Value::as_u64)
        {
            total_tokens = t;
            saw_tokens = true;
        } else if let Some(t) = v
            .get("payload")
            .filter(|_| v.get("type").and_then(Value::as_str) == Some("event_msg"))
            .filter(|p| p.get("type").and_then(Value::as_str) == Some("token_count"))
            .and_then(|p| p.get("info"))
            .and_then(|i| {
                i.get("last_token_usage")
                    .or_else(|| i.get("total_token_usage"))
            })
            .and_then(|u| u.get("total_tokens"))
            .and_then(Value::as_u64)
        {
            total_tokens = t;
            saw_tokens = true;
        }
    }
    TranscriptSnapshot {
        native_title: title_is_custom,
        title,
        model,
        total_tokens: saw_tokens.then_some(total_tokens),
    }
}

fn modified_secs(path: &Path) -> u64 {
    fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn extract_model_from_value(v: &Value) -> Option<String> {
    if let Some(pd) = v.get("providerData") {
        return pd
            .get("requestModelId")
            .or_else(|| pd.get("requestModelName"))
            .or_else(|| pd.get("model"))
            .and_then(Value::as_str)
            .map(sanitize_model_name);
    }
    if v.get("type").and_then(Value::as_str) == Some("turn_context") {
        return v
            .get("payload")
            .and_then(|p| p.get("model"))
            .and_then(Value::as_str)
            .map(sanitize_model_name);
    }
    None
}

fn extract_title_from_line(line: &str) -> Option<(String, bool)> {
    let value: Value = serde_json::from_str(line).ok()?;
    let (key, custom) = match value["type"].as_str()? {
        "custom-title" => ("customTitle", true),
        "ai-title" => ("aiTitle", false),
        _ => return None,
    };
    Some((value[key].as_str()?.to_owned(), custom))
}

fn extract_user_title_from_line(line: &str) -> Option<String> {
    let v: Value = serde_json::from_str(line).ok()?;
    let role_is_user = v.get("role").and_then(Value::as_str) == Some("user")
        || v.get("type").and_then(Value::as_str) == Some("user");
    if !role_is_user {
        return None;
    }
    let text = json_content_to_text(
        v.get("content")
            .or_else(|| v.get("message").and_then(|m| m.get("content")))?,
    )?;
    let trimmed = text.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.starts_with("C-b")
        || jsonl_tail::is_command_prefix(trimmed)
    {
        return None;
    }
    Some(trimmed.chars().take(60).collect())
}

fn extract_codex_user_title(line: &str) -> Option<String> {
    let v: Value = serde_json::from_str(line).ok()?;
    let payload = v.get("payload")?;
    if v.get("type").and_then(Value::as_str) != Some("response_item")
        || payload.get("type").and_then(Value::as_str) != Some("message")
        || payload.get("role").and_then(Value::as_str) != Some("user")
    {
        return None;
    }
    let text = jsonl_tail::extract_codex_title_text(payload.get("content"))?;
    let trimmed = text.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.starts_with("C-b")
        || is_codex_title_noise(trimmed)
    {
        return None;
    }
    Some(trimmed.chars().take(60).collect())
}

fn is_codex_title_noise(s: &str) -> bool {
    s.starts_with("# AGENTS.md instructions")
        || s.starts_with("<environment_context>")
        || s.starts_with("<kode-memory>")
        || s.starts_with("<permissions instructions>")
        || s.starts_with("<collaboration_mode>")
        || s.starts_with("<skills_instructions>")
}

fn json_content_to_text(v: &Value) -> Option<String> {
    if let Some(s) = v.as_str() {
        return Some(s.to_string());
    }
    let arr = v.as_array()?;
    let text = arr
        .iter()
        .filter_map(|item| {
            item.get("text")
                .or_else(|| item.get("input_text"))
                .or_else(|| item.get("output_text"))
                .or_else(|| item.get("content"))
                .and_then(Value::as_str)
        })
        .collect::<Vec<_>>()
        .join("\n");
    (!text.trim().is_empty()).then_some(text)
}

fn request_file_events(
    reader: impl Read,
    backend: &str,
    fallback_ms: Option<i64>,
    checkpoint: Option<u64>,
    parse: fn(&Value) -> Option<(String, UsageBucket)>,
    sink: &mut dyn FnMut(UsageEvent),
) -> io::Result<LineScan> {
    usage_scan::feed_json_lines(reader, checkpoint, &mut |value, offset| {
        if let Some((model, usage)) = parse(value) {
            sink(UsageEvent {
                backend: backend.to_string(),
                model,
                timestamp_ms: event_timestamp_ms(value).or(fallback_ms),
                usage,
                offset,
                session_id: None,
            });
        }
    })
}

/// Live reads keep the events delivered before an I/O error ends a scan.
fn collect_events(read: impl FnOnce(&mut dyn FnMut(UsageEvent)) -> io::Result<LineScan>) -> Vec<UsageEvent> {
    let mut events = Vec::new();
    let _ = read(&mut |event| events.push(event));
    events
}

fn scan_request_file(
    path: &Path,
    backend: &str,
    fallback_ms: Option<i64>,
    checkpoint: Option<u64>,
    parse: fn(&Value) -> Option<(String, UsageBucket)>,
    sink: &mut dyn FnMut(UsageEvent),
) -> io::Result<LineScan> {
    request_file_events(usage_scan::open(path)?, backend, fallback_ms, checkpoint, parse, sink)
}

pub(crate) fn parse_codebuddy_request(value: &Value) -> Option<(String, UsageBucket)> {
    let provider = value.get("providerData")?;
    let raw_model = provider
        .get("requestModelId")
        .or_else(|| provider.get("model"))?
        .as_str()?;
    let model = clean_model(raw_model);
    if model.is_empty() {
        return None;
    }
    let usage = provider.get("usage")?;
    let input = json_u64(usage, "inputTokens");
    let output = json_u64(usage, "outputTokens");
    let total = json_u64(usage, "totalTokens").max(input.saturating_add(output));
    if total == 0 {
        return None;
    }
    let cached = usage
        .get("inputTokensDetails")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .map(|item| json_u64(item, "cached_tokens"))
        .unwrap_or(0);
    Some((
        model,
        UsageBucket {
            input,
            output,
            cached,
            total,
            requests: 1,
        },
    ))
}

pub(crate) fn parse_claude_request(value: &Value) -> Option<(String, UsageBucket)> {
    if value.get("type").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    let message = value.get("message")?;
    let model = clean_model(message.get("model")?.as_str()?);
    if model.is_empty() {
        return None;
    }
    let usage = message.get("usage")?;
    let fresh_input = json_u64(usage, "input_tokens");
    let cache_write = json_u64(usage, "cache_creation_input_tokens");
    let cached =
        json_u64(usage, "cache_read_input_tokens").max(json_u64(usage, "cache_read_tokens"));
    let input = fresh_input
        .saturating_add(cache_write)
        .saturating_add(cached);
    let output = json_u64(usage, "output_tokens");
    let total = input.saturating_add(output);
    if total == 0 {
        return None;
    }
    Some((
        model,
        UsageBucket {
            input,
            output,
            cached,
            total,
            requests: 1,
        },
    ))
}

fn cursor_file_events(
    reader: impl Read,
    fallback_ms: Option<i64>,
    checkpoint: Option<u64>,
    sink: &mut dyn FnMut(UsageEvent),
) -> io::Result<LineScan> {
    let mut seen_generations = HashSet::new();
    usage_scan::feed_json_lines(reader, checkpoint, &mut |value, offset| {
        let Some((model, bucket, generation_id)) = parse_cursor_request(value) else {
            return;
        };
        if let Some(generation_id) = generation_id {
            if !seen_generations.insert(generation_id) {
                return;
            }
        }
        sink(UsageEvent {
            backend: "cursor".to_string(),
            model,
            timestamp_ms: event_timestamp_ms(value).or(fallback_ms),
            usage: bucket,
            offset,
            session_id: None,
        });
    })
}

pub(crate) fn parse_cursor_request(value: &Value) -> Option<(String, UsageBucket, Option<String>)> {
    let input = json_u64(value, "input_tokens");
    let output = json_u64(value, "output_tokens");
    let cached = json_u64(value, "cache_read_tokens");
    let total = input.saturating_add(output);
    if total == 0 && cached == 0 {
        return None;
    }
    let model = value
        .get("model")
        .and_then(Value::as_str)
        .map(clean_model)
        .filter(|model| !model.is_empty())
        .unwrap_or_else(|| "unknown".to_string());
    let generation_id = value
        .get("generation_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    Some((
        model,
        UsageBucket {
            input,
            output,
            cached,
            total,
            requests: 1,
        },
        generation_id,
    ))
}

const CODEX_STATE_DB: &str = "state_5.sqlite";
/// Rollout lines that carry a model or usage record stay small; larger lines
/// are instructions and tool output and are left unparsed unless a marker
/// shows up right at their start.
const MAX_UNFILTERED_ROLLOUT_LINE: usize = 4096;
const ROLLOUT_MARKERS: &[&[u8]] = &[b"\"turn_context\"", b"\"token_count\""];

fn rollout_line_matters(line: &[u8]) -> bool {
    line.len() < MAX_UNFILTERED_ROLLOUT_LINE
        || ROLLOUT_MARKERS.iter().any(|marker| {
            line[..(line.len()).min(512)]
                .windows(marker.len())
                .any(|window| window == *marker)
        })
}

pub(crate) fn is_codex_rollout(name: &str) -> bool {
    name.starts_with("rollout-") && (name.ends_with(".jsonl") || name.ends_with(".jsonl.zst"))
}

/// `rollout-<created>-<thread id>`; the id outlives the file's compression.
fn codex_rollout_id(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    let stem = name.strip_suffix(".jsonl.zst").or_else(|| name.strip_suffix(".jsonl"))?;
    if !stem.starts_with("rollout-") || stem.len() < 37 {
        return None;
    }
    let id = &stem[stem.len() - 36..];
    (id.bytes().all(|byte| byte.is_ascii_hexdigit() || byte == b'-') && id.matches('-').count() == 4)
        .then(|| id.to_string())
}

pub(super) fn rollout_is_on_disk(rollout: &Path) -> bool {
    cursor_usage::regular_file(rollout) || cursor_usage::regular_file(&rollout.with_extension("jsonl.zst"))
}

/// Codex keeps each thread's lifetime total in its own index. For a thread
/// whose rollout is gone that total is all there is: no input/output split and
/// no time finer than the thread's last activity.
fn codex_state_events(path: &Path, backend: &str) -> Vec<UsageEvent> {
    let Ok(db) = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return Vec::new();
    };
    let _ = db.busy_timeout(std::time::Duration::from_millis(200));
    let query = db
        .prepare("SELECT id, rollout_path, model, tokens_used, COALESCE(updated_at_ms, updated_at * 1000) FROM threads")
        .or_else(|_| db.prepare("SELECT id, rollout_path, model, tokens_used, updated_at * 1000 FROM threads"));
    let Ok(mut query) = query else {
        return Vec::new();
    };
    let Ok(rows) = query.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, i64>(3)?,
            row.get::<_, Option<i64>>(4)?,
        ))
    }) else {
        return Vec::new();
    };
    let mut events = Vec::new();
    for row in rows.flatten() {
        let (id, rollout, model, tokens_used, updated_at) = row;
        if tokens_used <= 0 || rollout_is_on_disk(Path::new(&rollout)) {
            continue;
        }
        events.push(UsageEvent {
            backend: backend.to_string(),
            model: clean_model(model.as_deref().unwrap_or("unknown")),
            timestamp_ms: updated_at,
            usage: UsageBucket { total: tokens_used as u64, ..UsageBucket::default() },
            offset: 0,
            session_id: Some(id),
        });
    }
    events.sort_by_key(|event| (event.timestamp_ms, event.session_id.clone()));
    events
}

fn scan_codex_rollout(
    reader: impl Read,
    backend: &str,
    fallback_ms: Option<i64>,
    checkpoint: Option<u64>,
    sink: &mut dyn FnMut(UsageEvent),
) -> io::Result<LineScan> {
    let mut model = String::from("unknown");
    let mut previous: Option<UsageBucket> = None;
    usage_scan::feed_lines(reader, checkpoint, &mut |line, offset| {
        if !rollout_line_matters(line) {
            return;
        }
        let Ok(value) = serde_json::from_slice::<Value>(line) else {
            return;
        };
        let entry_type = value.get("type").and_then(Value::as_str);
        let payload = value.get("payload").unwrap_or(&Value::Null);
        if entry_type == Some("turn_context") {
            if let Some(raw) = payload.get("model").and_then(Value::as_str) {
                let next = clean_model(raw);
                if !next.is_empty() {
                    model = next;
                }
            }
            return;
        }
        if entry_type != Some("event_msg")
            || payload.get("type").and_then(Value::as_str) != Some("token_count")
        {
            return;
        }
        let Some(info) = payload.get("info") else {
            return;
        };
        let last = info
            .get("last_token_usage")
            .filter(|v| v.is_object())
            .map(codex_usage);
        let delta = if let Some(total) = info.get("total_token_usage").filter(|v| v.is_object()) {
            let current = codex_usage(total);
            // A resumed rollout can begin with the parent thread's lifetime counters.
            let delta = match previous.as_ref() {
                Some(prior) if current.total >= prior.total => usage_delta(&current, prior),
                _ => last.unwrap_or_else(|| current.clone()),
            };
            previous = Some(current);
            delta
        } else if let Some(last) = last {
            previous = None;
            last
        } else {
            return;
        };
        if delta.total > 0 {
            sink(UsageEvent {
                backend: backend.to_string(),
                model: model.clone(),
                timestamp_ms: event_timestamp_ms(&value).or(fallback_ms),
                usage: UsageBucket {
                    requests: 1,
                    ..delta
                },
                offset,
                session_id: None,
            });
        }
    })
}

fn codex_usage(value: &Value) -> UsageBucket {
    let input = json_u64(value, "input_tokens");
    let output = json_u64(value, "output_tokens");
    let cached = json_u64(value, "cached_input_tokens");
    let total = json_u64(value, "total_tokens").max(input.saturating_add(output));
    UsageBucket {
        input,
        output,
        cached,
        total,
        requests: 0,
    }
}

pub(crate) fn usage_delta(current: &UsageBucket, previous: &UsageBucket) -> UsageBucket {
    fn delta(current: u64, previous: u64) -> u64 {
        if current >= previous {
            current - previous
        } else {
            current
        }
    }
    UsageBucket {
        input: delta(current.input, previous.input),
        output: delta(current.output, previous.output),
        cached: delta(current.cached, previous.cached),
        total: delta(current.total, previous.total),
        requests: 0,
    }
}

pub(super) fn for_each_json_line(path: &Path, mut visit: impl FnMut(&Value)) {
    let Ok(file) = File::open(path) else {
        return;
    };
    let _ = usage_scan::feed_json_lines(BufReader::new(file), None, &mut |value, _| visit(value));
}

pub(super) fn event_timestamp_ms(value: &Value) -> Option<i64> {
    let raw = value
        .get("timestamp")
        .or_else(|| value.get("created_at"))
        .or_else(|| value.get("createdAt"))?;
    if let Some(number) = raw.as_i64() {
        return Some(if number.abs() < 100_000_000_000 {
            number * 1_000
        } else {
            number
        });
    }
    let text = raw.as_str()?.trim();
    if let Ok(number) = text.parse::<i64>() {
        return Some(if number.abs() < 100_000_000_000 {
            number * 1_000
        } else {
            number
        });
    }
    chrono::DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|value| value.timestamp_millis())
}

fn clean_model(model: &str) -> String {
    sanitize_model_name(model).trim().to_string()
}

fn json_u64(doc: &Value, key: &str) -> u64 {
    doc.get(key)
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_f64().map(|n| n as u64))
                .or_else(|| v.as_str()?.parse().ok())
        })
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bot_runtime_usage_roots_are_scoped_by_target_and_slot() {
        let home = std::env::temp_dir().join(format!("kode-bot-usage-{}", uuid::Uuid::new_v4()));
        let base = home.join(".kode/bots-runtime");
        let mut expected = Vec::new();
        for (target, slot, leaf) in [
            ("codebuddy", "bot_one/main", "projects"),
            ("claude", "bot_one/child", "projects"),
            ("tclaude", "bot_two/main", "projects"),
            ("codex", "bot_one/main", "sessions"),
            ("codex", "bot_one/main", "archived_sessions"),
            ("codex", "bot_one/main", CODEX_STATE_DB),
            ("tcodex", "bot_two/child", "sessions"),
            ("tcodex", "bot_two/child", "archived_sessions"),
            ("tcodex", "bot_two/child", CODEX_STATE_DB),
        ] {
            let path = base.join(slot).join(target).join(leaf);
            if leaf == CODEX_STATE_DB {
                File::create(&path).unwrap();
            } else {
                fs::create_dir_all(&path).unwrap();
            }
            expected.push((target, path));
        }
        for (slot, dir) in [
            ("bot_one/main", "antigravity-cli"),
            ("bot_one/child", "antigravity"),
        ] {
            let brain = base
                .join(slot)
                .join("antigravity/.gemini")
                .join(dir)
                .join("brain");
            let logs = brain.join("conversation/.system_generated/logs");
            fs::create_dir_all(&logs).unwrap();
            let transcript = logs.join("transcript.jsonl");
            fs::write(
                &transcript,
                r#"{"model":"gemini-test","input_tokens":10,"output_tokens":2}"#,
            )
            .unwrap();
            let events = AntigravityUsage.parse_usage_file(&transcript, None);
            assert_eq!(events.len(), 1);
            assert_eq!(events[0].usage.total, 12);
            expected.push(("antigravity", brain));
        }
        fs::create_dir_all(base.join("bot_one/other/tcodex/sessions")).unwrap();
        for source in usage_sources() {
            let mut expected_roots: Vec<_> = expected
                .iter()
                .filter(|(target, _)| *target == source.usage_key())
                .map(|(_, path)| path.clone())
                .collect();
            expected_roots.sort_unstable();
            let actual: Vec<_> = source
                .usage_roots(&home)
                .into_iter()
                .filter(|path| path.starts_with(&base))
                .collect();
            assert_eq!(actual, expected_roots, "{}", source.usage_key());
        }
        let leaf = base.join("bot_two/child/tcodex/sessions");
        let mut roots = vec![leaf.clone()];
        append_bot_runtime_roots(&mut roots, &home, "tcodex", &["sessions", "sessions"]);
        assert_eq!(roots, vec![leaf]);
        fs::remove_dir_all(home).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn bot_runtime_usage_roots_skip_symlinks_at_every_level() {
        use std::os::unix::fs::symlink;

        let root = std::env::temp_dir().join(format!("kode-bot-usage-links-{}", uuid::Uuid::new_v4()));
        let home = root.join("home");
        let real_kode = root.join("global/.kode");
        let real_base = real_kode.join("bots-runtime");
        let real_bot = real_base.join("bot");
        let real_slot = real_bot.join("main");
        let real_target = real_slot.join("antigravity");
        let real_gemini = real_target.join(".gemini");
        let real_cli = real_gemini.join("antigravity-cli");
        let real_brain = real_cli.join("brain");
        fs::create_dir_all(&real_brain).unwrap();
        let mut destination = home.clone();
        for source in [
            real_kode, real_base, real_bot, real_slot, real_target, real_gemini, real_cli, real_brain,
        ] {
            fs::create_dir_all(&destination).unwrap();
            let link = destination.join(source.file_name().unwrap());
            symlink(&source, &link).unwrap();
            let mut roots = Vec::new();
            append_bot_runtime_roots(
                &mut roots,
                &home,
                "antigravity",
                &[".gemini/antigravity-cli/brain"],
            );
            assert!(roots.is_empty(), "followed {}", link.display());
            fs::remove_file(&link).unwrap();
            destination = link;
        }
        let real_db = root.join(CODEX_STATE_DB);
        File::create(&real_db).unwrap();
        let codex = home.join(".kode/bots-runtime/bot/main/codex");
        fs::create_dir_all(&codex).unwrap();
        symlink(&real_db, codex.join(CODEX_STATE_DB)).unwrap();
        let mut roots = Vec::new();
        append_bot_runtime_roots(&mut roots, &home, "codex", &[CODEX_STATE_DB]);
        assert!(roots.is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn bot_runtime_usage_roots_resolve_dynamic_directory_overlays_and_reject_symlinks() {
        let root = std::env::temp_dir().join(format!(
            "kode-bot-dynamic-usage-{}",
            uuid::Uuid::new_v4()
        ));
        let home = root.join("home");
        let base = home.join(".kode/bots-runtime");
        let mut expected = Vec::new();

        for (kind, marker_text, slot, dir_name, leaves) in [
            ("codebuddy", "codebuddy", "bot_one/main", "directory-cb111", &["projects"][..]),
            ("claude", "claude", "bot_one/child", "directory-cl222", &["projects"][..]),
            ("tclaude", "tclaude\n", "bot_two/main", "directory-tc333", &["projects"][..]),
            (
                "codex",
                "codex",
                "bot_one/main",
                "directory-cx444",
                &["sessions", "archived_sessions", CODEX_STATE_DB][..],
            ),
            (
                "tcodex",
                " tcodex\n",
                "bot_two/child",
                "directory-tx555",
                &["sessions", "archived_sessions", CODEX_STATE_DB][..],
            ),
            (
                "antigravity",
                "antigravity",
                "bot_one/main",
                "directory-ag666",
                &[".gemini/antigravity-cli/brain"][..],
            ),
            (
                "antigravity",
                "antigravity\n",
                "bot_two/child",
                "directory-ag777",
                &[".gemini/antigravity/brain"][..],
            ),
        ] {
            let overlay = base.join(slot).join(dir_name);
            fs::create_dir_all(&overlay).unwrap();
            fs::write(overlay.join(OVERLAY_KIND_FILE), marker_text).unwrap();
            for leaf in leaves {
                let path = overlay.join(leaf);
                if *leaf == CODEX_STATE_DB {
                    File::create(&path).unwrap();
                } else {
                    fs::create_dir_all(&path).unwrap();
                }
                expected.push((kind, path));
            }
        }

        // Unmarked, oversized, directory-typed marker, and non-`directory-*` entries must never match.
        let unmarked = base.join("bot_one/main/directory-unmarked");
        fs::create_dir_all(unmarked.join("sessions")).unwrap();
        fs::create_dir_all(unmarked.join("projects")).unwrap();

        let oversized = base.join("bot_one/main/directory-oversized");
        fs::create_dir_all(oversized.join("sessions")).unwrap();
        fs::write(
            oversized.join(OVERLAY_KIND_FILE),
            format!("codex{}", " ".repeat(MAX_OVERLAY_KIND_BYTES)),
        )
        .unwrap();

        let dir_marker = base.join("bot_one/main/directory-dir-marker");
        fs::create_dir_all(dir_marker.join("sessions")).unwrap();
        fs::create_dir_all(dir_marker.join(OVERLAY_KIND_FILE)).unwrap();

        let wrong_prefix = base.join("bot_one/main/custom-codex");
        fs::create_dir_all(wrong_prefix.join("sessions")).unwrap();
        fs::write(wrong_prefix.join(OVERLAY_KIND_FILE), "codex").unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            let outside_marker = root.join("outside-kind");
            fs::write(&outside_marker, "codex").unwrap();
            let linked_marker_overlay = base.join("bot_one/main/directory-linked-marker");
            fs::create_dir_all(linked_marker_overlay.join("sessions")).unwrap();
            symlink(&outside_marker, linked_marker_overlay.join(OVERLAY_KIND_FILE)).unwrap();

            let outside_overlay = root.join("outside-directory-overlay");
            fs::create_dir_all(outside_overlay.join("sessions")).unwrap();
            fs::write(outside_overlay.join(OVERLAY_KIND_FILE), "tcodex").unwrap();
            symlink(
                &outside_overlay,
                base.join("bot_two/child/directory-linked-dir"),
            )
            .unwrap();
        }

        for source in usage_sources() {
            let mut expected_roots: Vec<_> = expected
                .iter()
                .filter(|(kind, _)| *kind == source.usage_key())
                .map(|(_, path)| path.clone())
                .collect();
            expected_roots.sort_unstable();
            let actual: Vec<_> = source
                .usage_roots(&home)
                .into_iter()
                .filter(|path| path.starts_with(&base))
                .collect();
            assert_eq!(actual, expected_roots, "{}", source.usage_key());
        }

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn page_candidates_sorts_dedupes_and_slices() {
        let c = |id: &str, t: u64| SessionCandidate {
            session_id: id.into(),
            path: PathBuf::from(format!("/nonexistent/{id}-{t}.jsonl")),
            last_modified_secs: t,
        };
        let all = vec![c("a", 1), c("b", 5), c("a", 9), c("c", 3), c("d", 7)];
        // 去重后倒序: a(9) d(7) b(5) c(3)
        let (page, more) = page_candidates(all, 0, 2);
        let ids: Vec<_> = page.iter().map(|c| c.session_id.as_str()).collect();
        assert_eq!(ids, ["a", "d"]);
        assert_eq!(page[0].last_modified_secs, 9);
        assert!(more);
        let all = vec![c("a", 1), c("b", 5), c("c", 3)];
        let (page, more) = page_candidates(all, 2, 2);
        assert_eq!(page.len(), 1);
        assert!(!more);
    }

    #[test]
    fn codex_thread_paths_normalize_windows_verbatim_prefixes() {
        #[cfg(windows)]
        {
            assert!(same_session_path(
                Path::new(r"\\?\D:\kode\kode"),
                Path::new(r"d:\kode\kode"),
            ));
            assert!(!same_session_path(
                Path::new(r"D:\kode\kode"),
                Path::new(r"D:\kode\other"),
            ));
        }
        #[cfg(not(windows))]
        {
            assert!(same_session_path(
                Path::new("/tmp/kode"),
                Path::new("/tmp/kode"),
            ));
        }
    }

    #[test]
    #[cfg(windows)]
    fn usage_path_id_spells_one_file_one_way() {
        let key = usage_path_id(Path::new(r"C:\Users\me\.kode\usage\a.jsonl"));
        assert_eq!(key, "c:/users/me/.kode/usage/a.jsonl");
        for spelling in [
            r"C:/Users/me/.kode/usage/a.jsonl",
            r"c:\users\ME\.kode\usage\A.jsonl",
            r"\\?\C:\Users\me\.kode\usage\a.jsonl",
        ] {
            assert_eq!(usage_path_id(Path::new(spelling)), key, "{spelling}");
        }
        assert_ne!(usage_path_id(Path::new(r"C:\Users\me\.kode\usage\b.jsonl")), key);
    }

    #[test]
    #[ignore = "requires KODE_BENCH_CWD and a local Codex/Tcodex state database"]
    fn live_codex_history_page_benchmark() {
        let cwd = std::env::var("KODE_BENCH_CWD").expect("KODE_BENCH_CWD");
        let started = std::time::Instant::now();
        let (page, _) = profile(Backend::Tcodex).list_sessions_page(Path::new(&cwd), 0, 5);
        eprintln!(
            "tcodex history page: {} rows in {:?}",
            page.len(),
            started.elapsed()
        );
        assert!(!page.is_empty());
    }

    #[test]
    fn registry_covers_known_keys() {
        assert!(profile_for_key("codebuddy").is_some());
        assert!(profile_for_key("claude-internal").is_some());
        assert!(profile_for_key("tclaude").is_some());
        assert!(profile_for_key("tclaude").unwrap().has_idle_animation());
        assert_eq!(profile_for_key("tclaude").unwrap().kind(), Backend::Tclaude);
        assert_eq!(profile_for_key("tcodex").unwrap().kind(), Backend::Tcodex);
        assert!(profile_for_key("tcodex")
            .unwrap()
            .has_authoritative_turn_lifecycle());
        assert!(profile_for_key("tcodex").unwrap().has_idle_animation());
        assert!(profile_for_key("codex").unwrap().resume_style() == ResumeStyle::Subcommand);
        // tcodex keeps Codex resume syntax but has an isolated storage identity.
        assert_eq!(profile_for_key("tcodex").unwrap().kind(), Backend::Tcodex);
        assert_eq!(
            profile_for_key("tcodex").unwrap().resume_style(),
            ResumeStyle::Subcommand
        );
        assert!(!profile_for_key("cursor")
            .unwrap()
            .supports_session_id_flag());
        assert_eq!(
            profile_for_key("opencode").unwrap().resume_style(),
            ResumeStyle::SessionFlag
        );
        let kimi = profile_for_key("kimi").unwrap();
        assert_eq!(kimi.resume_style(), ResumeStyle::SessionFlag);
        assert!(!kimi.supports_session_id_flag());
        assert!(profile_for_key("foo").is_none());
        assert_eq!(all_profiles().len(), 8);
    }

    #[test]
    fn kimi_usage_reads_usage_records_from_wire_files() {
        let profile = profile_for_key("kimi").unwrap();
        let root = std::env::temp_dir().join(format!("kode-kimi-usage-{}", uuid::Uuid::new_v4()));
        let main = root.join("sessions/wd_w_1/session_a/agents/main");
        fs::create_dir_all(&main).unwrap();
        let wire = main.join("wire.jsonl");
        fs::write(&wire, concat!(
            r#"{"type":"profile.bind","agentId":"main","modelAlias":"kimi-code/k","systemPrompt":"usage.record"}"#, "\n",
            r#"{"type":"usage.record","agentId":"main","model":"kimi-code/k","usage":{"inputOther":10,"output":4,"inputCacheRead":90,"inputCacheCreation":0},"time":1794550015076}"#, "\n",
            r#"{"type":"token_counting.turn_recorded","agentId":"main","tokens":104}"#, "\n",
        )).unwrap();
        assert!(profile.usage_file_matches(&wire));
        assert!(!profile.usage_file_matches(&root.join("user-history/x.jsonl")));
        let events = profile.parse_usage_file(&wire, None);
        let _ = fs::remove_dir_all(&root);
        assert_eq!(events.len(), 1);
        let e = &events[0];
        assert_eq!((e.backend.as_str(), e.model.as_str()), ("kimi", "kimi-code/k"));
        assert_eq!(e.timestamp_ms, Some(1794550015076));
        assert_eq!(
            (e.usage.input, e.usage.output, e.usage.cached, e.usage.total),
            (100, 4, 90, 104)
        );
    }

    #[test]
    fn tcodex_resume_lookup_and_history_use_the_separate_root() {
        let root = std::env::temp_dir().join(format!("kode-tcodex-home-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let old_home = std::env::var_os("HOME");
        let old_codex_home = std::env::var_os("CODEX_HOME");
        std::env::set_var("HOME", &root);
        std::env::remove_var("CODEX_HOME");
        let sid = "11111111-1111-4111-8111-111111111111";
        let cwd = Path::new("/tmp/example-workspace");
        for (kind, model, name) in [
            (Backend::Codex, "gpt-codex", "Codex title"),
            (Backend::Tcodex, "gpt-tcodex", "Tcodex title"),
        ] {
            let home = kind.codex_home(&root);
            fs::create_dir_all(home.join("sessions/2026")).unwrap();
            fs::write(home.join(format!("sessions/2026/rollout-{sid}.jsonl")), format!(
                "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{sid}\",\"cwd\":\"/tmp/example-workspace\"}}}}\n{{\"type\":\"turn_context\",\"payload\":{{\"model\":\"{model}\"}}}}\n"
            )).unwrap();
            let db = rusqlite::Connection::open(home.join("state_5.sqlite")).unwrap();
            db.execute("CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT)", [])
                .unwrap();
            db.execute(
                "INSERT INTO threads (id, name) VALUES (?1, ?2)",
                [sid, name],
            )
            .unwrap();
        }
        let tcodex = profile_for_key("tcodex").unwrap();
        let codex = profile_for_key("codex").unwrap();
        let actual_path = tcodex.find_session_path(cwd, sid);
        let tcodex_history = tcodex.list_sessions(cwd);
        let codex_history = codex.list_sessions(cwd);
        let name = codex_title::read_thread_name(&root.join(".tcodex/state_5.sqlite"), sid);
        // Restore HOME before asserting, so failures don't leak into other tests.
        match old_home {
            Some(home) => std::env::set_var("HOME", home),
            None => std::env::remove_var("HOME"),
        }
        match old_codex_home {
            Some(home) => std::env::set_var("CODEX_HOME", home),
            None => std::env::remove_var("CODEX_HOME"),
        }
        assert_eq!(
            actual_path.unwrap(),
            root.join(format!(".tcodex/sessions/2026/rollout-{sid}.jsonl"))
        );
        assert_eq!(tcodex_history.len(), 1);
        assert_eq!(tcodex_history[0].session_id, sid);
        assert_eq!(tcodex_history[0].model.as_deref(), Some("gpt-tcodex"));
        assert_eq!(tcodex_history[0].title.as_deref(), Some("Tcodex title"));
        assert_eq!(codex_history[0].title.as_deref(), Some("Codex title"));
        assert_eq!(name.flatten().as_deref(), Some("Tcodex title"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn claude_usage_respects_custom_projects() {
        let home=Path::new("/tmp/example-home");
        let old=std::env::var_os("CLAUDE_CONFIG_DIR");
        std::env::set_var("CLAUDE_CONFIG_DIR","/tmp/example-claude");
        let roots=profile_for_key("claude").unwrap().usage_roots(home);
        match old {Some(v)=>std::env::set_var("CLAUDE_CONFIG_DIR",v),None=>std::env::remove_var("CLAUDE_CONFIG_DIR")}
        assert!(roots.starts_with(&[home.join(".claude/projects"), PathBuf::from("/tmp/example-claude/projects")]));
        assert!(roots.contains(&home.join(".kode/claude-home/projects")));
    }

    #[test]
    fn codex_usage_respects_custom_home_without_redirecting_tcodex() {
        let old_home = std::env::var_os("CODEX_HOME");
        std::env::set_var("CODEX_HOME", "/tmp/example-codex-home");
        let home = Path::new("/tmp/example-home");
        let codex = profile_for_key("codex").unwrap().usage_roots(home);
        let tcodex = profile_for_key("tcodex").unwrap().usage_roots(home);
        match old_home {
            Some(value) => std::env::set_var("CODEX_HOME", value),
            None => std::env::remove_var("CODEX_HOME"),
        }
        assert_eq!(codex[0], PathBuf::from("/tmp/example-codex-home/sessions"));
        assert!(codex.contains(&home.join(".kode/codex-home/sessions")));
        assert!(codex.contains(&PathBuf::from("/tmp/example-codex-home/state_5.sqlite")));
        // Archived threads and the thread index stay beside the sessions dir.
        assert_eq!(
            tcodex,
            vec![
                PathBuf::from("/tmp/example-home/.tcodex/sessions"),
                PathBuf::from("/tmp/example-home/.tcodex/archived_sessions"),
                PathBuf::from("/tmp/example-home/.tcodex/state_5.sqlite"),
            ]
        );
    }

    #[test]
    fn isolated_usage_roots_include_overrides_and_deduplicate_native_paths() {
        let home = Path::new("/tmp/example-home");
        for (key, env, dir, suffix) in [
            ("antigravity", "KODE_ANTIGRAVITY_HOME", ".gemini/kode-antigravity", "brain"),
            ("codebuddy", "KODE_CODEBUDDY_HOME", ".kode/codebuddy-home", "projects"),
            ("claude", "KODE_CLAUDE_HOME", ".kode/claude-home", "projects"),
            ("codex", "KODE_CODEX_HOME", ".kode/codex-home", "sessions"),
        ] {
            let source = usage_sources().iter().find(|s| s.usage_key() == key).unwrap();
            let old = std::env::var_os(env);
            std::env::set_var(env, home.join("override"));
            let roots = source.usage_roots(home);
            std::env::set_var(env, home.join(dir));
            let same = source.usage_roots(home);
            match old {
                Some(value) => std::env::set_var(env, value),
                None => std::env::remove_var(env),
            }
            assert!(roots.contains(&home.join(dir).join(suffix)));
            assert!(roots.contains(&home.join("override").join(suffix)));
            assert_eq!(same.iter().collect::<HashSet<_>>().len(), same.len());
            if key == "antigravity" {
                assert!(roots.contains(&home.join(".gemini/antigravity-cli/brain")));
                assert!(roots.contains(&home.join(".gemini/antigravity/brain")));
            }
        }
    }

    #[test]
    fn tcodex_usage_uses_its_own_root_and_backend_label() {
        let profile = profile_for_key("tcodex").unwrap();
        assert_eq!(
            profile.usage_roots(Path::new("/tmp/example-home")),
            vec![
                PathBuf::from("/tmp/example-home/.tcodex/sessions"),
                PathBuf::from("/tmp/example-home/.tcodex/archived_sessions"),
                PathBuf::from("/tmp/example-home/.tcodex/state_5.sqlite"),
            ]
        );
        let root = std::env::temp_dir().join(format!("kode-tcodex-usage-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let file = root.join("rollout.jsonl");
        fs::write(&file, concat!(
            r#"{"type":"turn_context","payload":{"model":"gpt-test"}}"#, "\n",
            r#"{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":30,"output_tokens":7,"total_tokens":37}}}}"#, "\n"
        )).unwrap();
        let events = profile.parse_usage_file(&file, None);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].backend, "tcodex");
        assert_eq!(events[0].model, "gpt-test");
        assert_eq!(events[0].usage.total, 37);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn session_list_skips_claude_command_before_prompt() {
        let command = r#"{"type":"user","message":{"content":"<local-command-caveat>injected"}}"#;
        let prompt = r#"{"type":"user","message":{"content":"分析这个设计"}}"#;
        assert_eq!(extract_user_title_from_line(command), None);
        assert_eq!(
            extract_user_title_from_line(prompt).as_deref(),
            Some("分析这个设计")
        );
    }

    #[test]
    fn codebuddy_request_is_grouped_by_model() {
        let value = serde_json::json!({
            "type": "message",
            "providerData": {
                "requestModelId": "claude-opus-4.7",
                "usage": {
                    "totalTokens": 120,
                    "inputTokens": 100,
                    "outputTokens": 20,
                    "inputTokensDetails": [{"cached_tokens": 40}]
                }
            }
        });
        let (model, usage) = parse_codebuddy_request(&value).unwrap();
        assert_eq!(model, "claude-opus-4.7");
        assert_eq!(
            (usage.input, usage.output, usage.cached, usage.total),
            (100, 20, 40, 120)
        );
    }

    #[test]
    fn claude_cache_write_and_read_are_input() {
        let value = serde_json::json!({
            "type": "assistant",
            "message": {"model": "claude-sonnet-4", "usage": {
                "input_tokens": 10,
                "cache_creation_input_tokens": 30,
                "cache_read_input_tokens": 50,
                "output_tokens": 20
            }}
        });
        let (_, usage) = parse_claude_request(&value).unwrap();
        assert_eq!(
            (usage.input, usage.output, usage.cached, usage.total),
            (90, 20, 50, 110)
        );
    }

    #[test]
    fn cursor_hook_usage_comes_from_stop() {
        let doc = serde_json::json!({
            "input_tokens": 8,
            "output_tokens": 1,
            "model": "grok-4.6",
            "generation_id": "g1",
            "conversation_id": "chat"
        });
        let usage = hook_usage("stop", &doc).unwrap();
        assert_eq!((usage.input, usage.output), (8, 1));
        assert_eq!(usage.model.as_deref(), Some("grok-4.6"));
        assert!(hook_usage("Stop", &doc).is_some());
        assert!(hook_usage("UserPromptSubmit", &doc).is_none());
    }

    #[test]
    fn cursor_file_dedupes_generation_id() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "kode-backend-cursor-{}-{unique}.jsonl",
            std::process::id()
        ));
        fs::write(
            &path,
            r#"{"timestamp":"2026-08-20T00:00:00Z","model":"grok-4.6","input_tokens":10,"output_tokens":2,"generation_id":"g1"}
{"timestamp":"2026-08-20T00:00:01Z","model":"grok-4.6","input_tokens":10,"output_tokens":2,"generation_id":"g1"}
{"timestamp":"2026-08-20T00:00:02Z","model":"grok-4.6","input_tokens":4,"output_tokens":1,"generation_id":"g2"}
"#,
        )
        .unwrap();
        let events = BackendProfile::parse_usage_file(&CursorProfile, &path, None);
        fs::remove_file(&path).ok();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].usage.total, 12);
        assert_eq!(events[1].usage.total, 5);
    }

    #[test]
    fn parses_rfc3339_event_timestamp() {
        let value = serde_json::json!({"timestamp": "2026-01-01T00:00:00Z"});
        assert_eq!(event_timestamp_ms(&value), Some(1_767_225_600_000));
    }

    #[test]
    fn codex_cumulative_usage_uses_delta() {
        let previous = UsageBucket {
            input: 100,
            output: 20,
            cached: 40,
            total: 120,
            requests: 0,
        };
        let current = UsageBucket {
            input: 160,
            output: 35,
            cached: 70,
            total: 195,
            requests: 0,
        };
        let delta = usage_delta(&current, &previous);
        assert_eq!(
            (delta.input, delta.output, delta.cached, delta.total),
            (60, 15, 30, 75)
        );
    }

    fn parse_rollout(path: &Path) -> Vec<UsageEvent> {
        collect_events(|sink| scan_codex_rollout(usage_scan::open(path).unwrap(), "codex", None, None, sink))
    }

    fn rollout_line(total: u64, last: u64) -> String {
        serde_json::json!({
            "type":"event_msg","payload":{"type":"token_count","info":{
                "total_token_usage":{"total_tokens":total},"last_token_usage":{"total_tokens":last}
            }}
        }).to_string()
    }

    fn compressed_rollout(name: &str, plain: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("kode-zst-{}-{name}", std::process::id()));
        fs::write(&path, ruzstd::encoding::compress_to_vec(plain.as_bytes(), ruzstd::encoding::CompressionLevel::Fastest)).unwrap();
        path
    }

    #[test]
    fn archived_rollouts_decode_and_keep_the_rollout_identity() {
        let root = std::env::temp_dir().join(format!("kode-zst-{}-dir", std::process::id()));
        let default_home = root.join(".codex");
        fs::create_dir_all(default_home.join("archived_sessions")).unwrap();
        let id = "019f8504-d218-76c0-816f-df251bd6b8f9";
        let plain = default_home.join(format!("rollout-2026-07-21T22-11-53-{id}.jsonl"));
        let turn = r#"{"timestamp":"2026-07-21T12:00:00Z","type":"turn_context","payload":{"model":"gpt-5.5"}}"#;
        fs::write(&plain, format!("{turn}\n{}\n", rollout_line(5_228_000_108, 30000))).unwrap();
        let archived = default_home.join("archived_sessions").join(format!("rollout-2026-07-21T22-11-53-{id}.jsonl.zst"));
        fs::write(&archived, ruzstd::encoding::compress_to_vec(fs::read(&plain).unwrap().as_slice(), ruzstd::encoding::CompressionLevel::Fastest)).unwrap();
        let profile: &dyn UsageSource = &CODEX_PROFILE;
        assert!(profile.usage_file_matches(&plain) && profile.usage_file_matches(&archived));
        assert!(!profile.usage_file_matches(&root.join("rollout-2026.jsonl.zst.bak")));
        assert_eq!(profile.usage_source_id(&plain), profile.usage_source_id(&archived));
        assert!(profile.usage_source_id(&archived).ends_with(id));
        let live = profile.parse_usage_file(&plain, None);
        assert_eq!(live.iter().map(|e| e.usage.total).collect::<Vec<_>>(), vec![30000]);
        let archived_events = profile.parse_usage_file(&archived, None);
        assert_eq!(archived_events.iter().map(|e| e.usage.total).collect::<Vec<_>>(), live.iter().map(|e| e.usage.total).collect::<Vec<_>>());
        assert_eq!(archived_events.iter().map(|e| e.offset).collect::<Vec<_>>(), live.iter().map(|e| e.offset).collect::<Vec<_>>());
        assert_eq!(archived_events[0].model, "gpt-5.5");
        let index_home = std::env::var_os("CODEX_HOME").filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or(default_home);
        let roots = profile.usage_roots(&root);
        assert!(roots.contains(&index_home.join("archived_sessions")) && roots.contains(&index_home.join("state_5.sqlite")));
        assert_eq!(profile.usage_mode(&index_home.join("state_5.sqlite")), UsageMode::Snapshot);
        assert_eq!(profile.usage_mode(&archived), UsageMode::Append);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn thread_index_covers_only_threads_without_a_rollout() {
        let root = std::env::temp_dir().join(format!("kode-codex-index-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let rollout = root.join("rollout-2026-08-02T10-00-00-01a08a9b-3843-7142-92df-d5e216af043b.jsonl");
        fs::write(&rollout, rollout_line(100, 100)).unwrap();
        let archived = root.join("rollout-2026-08-02T11-00-00-01a08a9b-3843-7142-92df-d5e216af043c.jsonl");
        fs::write(root.join(format!("{}.zst", archived.display())), ruzstd::encoding::compress_to_vec(rollout_line(100, 100).as_bytes(), ruzstd::encoding::CompressionLevel::Fastest)).unwrap();
        let db = Connection::open(root.join("state_5.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, model TEXT, tokens_used INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, updated_at_ms INTEGER, archived INTEGER NOT NULL DEFAULT 0)").unwrap();
        let missing = root.join("missing.jsonl");
        for (id, path, tokens) in [("has-rollout", rollout.as_path(), 900), ("has-zst", archived.as_path(), 900), ("gone", missing.as_path(), 500), ("empty", missing.as_path(), 0)] {
            db.execute("INSERT INTO threads (id, rollout_path, model, tokens_used, updated_at, updated_at_ms) VALUES (?1, ?2, 'gpt-5.6-sol', ?3, 1, 1785000000000)", rusqlite::params![id, path.to_string_lossy(), tokens]).unwrap();
        }
        drop(db);
        let events = codex_state_events(&root.join("state_5.sqlite"), "codex");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].session_id.as_deref(), Some("gone"));
        assert_eq!(events[0].usage.total, 500);
        assert_eq!(events[0].timestamp_ms, Some(1_785_000_000_000));
        assert_eq!(events[0].model, "gpt-5.6-sol");
        assert_eq!(events[0].usage.requests, 0, "a lifetime total is not a request count");
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn scan_offsets_and_checkpoint_follow_line_ends() {
        let root = std::env::temp_dir().join(format!("kode-ledger-lines-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("rollout-2026-09-10T17-17-03-01a08a9b-3843-7142-92df-d5e216af043b.jsonl");
        let (first, second) = (rollout_line(10, 10), rollout_line(35, 25));
        fs::write(&path, format!("{first}\n{second}\n")).unwrap();
        let zst = compressed_rollout("rollout-2026-09-10T17-17-03-01a08a9b-3843-7142-92df-d5e216af043b.jsonl.zst", &fs::read_to_string(&path).unwrap());
        let scan = |path: &Path, checkpoint| {
            let mut events = Vec::new();
            let scan = scan_codex_rollout(usage_scan::open(path).unwrap(), "codex", None, checkpoint, &mut |event| events.push(event)).unwrap();
            (events, scan)
        };
        let (events, plain) = scan(&path, None);
        assert_eq!(events.iter().map(|e| e.offset).collect::<Vec<_>>(), vec![first.len() as u64 + 1, (first.len() + second.len()) as u64 + 2]);
        let (_, compressed) = scan(&zst, None);
        assert_eq!((plain.bytes, plain.hash), (compressed.bytes, compressed.hash), "compression keeps the watermark stable");
        let (_, at_first) = scan(&path, Some(first.len() as u64 + 1));
        assert_eq!(at_first.checkpoint_hash, Some(usage_scan::line_step(0, format!("{first}\n").as_bytes())), "checkpoint matches the hash of the first line");
        let (_, beyond) = scan(&path, Some(plain.bytes + 5));
        assert_eq!(beyond.checkpoint_hash, None, "a checkpoint past EOF is never reached");
        let (_, middle) = scan(&path, Some(7));
        assert_eq!(middle.checkpoint_hash, None, "checkpoints sit on line ends only");
        assert!(rollout_line_matters(rollout_line(1, 1).as_bytes()));
        let mut long = r#"{"text":""#.to_string();
        while long.len() < MAX_UNFILTERED_ROLLOUT_LINE { long.push_str("x") }
        assert!(!rollout_line_matters(long.as_bytes()), "large tool output lines stay unparsed");
        let marked = format!(r#"{{"payload":{{"type":"token_count"}},"text":"{}""#, "x".repeat(5000));
        assert!(rollout_line_matters(marked.as_bytes()));
        fs::remove_dir_all(&root).unwrap();
        let _ = fs::remove_file(zst);
    }

    #[test]
    fn resumed_rollout_excludes_inherited_usage_from_first_event() {
        let path =
            std::env::temp_dir().join(format!("kode-inherited-usage-{}.jsonl", std::process::id()));
        let rows = [
            (5_227_970_108_u64, 128616),
            (5_227_970_108, 128616),
            (5_228_000_108, 30000),
        ];
        let lines: Vec<_> = rows
            .iter()
            .map(|(total, last)| {
                serde_json::json!({
            "type":"event_msg","payload":{"type":"token_count","info":{
                "total_token_usage":{"total_tokens":total},"last_token_usage":{"total_tokens":last}
            }}
        }).to_string()
            })
            .collect();
        fs::write(&path, lines.join("\n")).unwrap();
        let events = parse_rollout(&path);
        fs::remove_file(path).unwrap();
        assert_eq!(
            events.iter().map(|e| e.usage.total).collect::<Vec<_>>(),
            vec![128616, 30000]
        );
    }

    #[test]
    fn tcodex_usage_keeps_its_backend_identity() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "kode-backend-tcodex-{}-{unique}.jsonl",
            std::process::id()
        ));
        fs::write(
            &path,
            concat!(
                "{\"type\":\"turn_context\",\"payload\":{\"model\":\"gpt-5.6-codex\"}}\n",
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"info\":{\"last_token_usage\":{\"input_tokens\":80,\"output_tokens\":20,\"total_tokens\":100}}}}\n"
            ),
        )
        .unwrap();

        let events = BackendProfile::parse_usage_file(&TCODEX_PROFILE, &path, None);
        fs::remove_file(&path).ok();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].backend, "tcodex");
        assert_eq!(events[0].model, "gpt-5.6-codex");
        assert_eq!(events[0].usage.total, 100);
    }

    #[test]
    fn antigravity_usage_reads_transcript_jsonl_and_ignores_full_log() {
        let root =
            std::env::temp_dir().join(format!("kode-agy-usage-{}", uuid::Uuid::new_v4()));
        let logs = root.join("brain/conv-1/.system_generated/logs");
        fs::create_dir_all(&logs).unwrap();
        let transcript = logs.join("transcript.jsonl");
        let full = logs.join("transcript_full.jsonl");
        fs::write(
            &transcript,
            concat!(
                r#"{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","created_at":"2026-12-06T12:17:31Z","model":"gemini-4-neon-high","input_tokens":100,"cache_read_tokens":40,"output_tokens":20}"#,
                "\n",
                r#"{"step_index":2,"source":"SYSTEM","type":"CHECKPOINT","created_at":"2026-12-06T12:18:00Z","input_tokens":10,"cache_read_tokens":50,"output_tokens":5}"#,
                "\n",
            ),
        )
        .unwrap();
        fs::write(&full, "{}\n").unwrap();

        assert!(AntigravityUsage.usage_file_matches(&transcript));
        assert!(!AntigravityUsage.usage_file_matches(&full));
        assert!(usage_sources()
            .iter()
            .any(|source| source.usage_key() == "antigravity"));

        let events = AntigravityUsage.parse_usage_file(&transcript, None);
        let _ = fs::remove_dir_all(&root);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].backend, "antigravity");
        assert_eq!(events[0].model, "gemini-4-neon-high");
        assert_eq!(
            (
                events[0].usage.input,
                events[0].usage.output,
                events[0].usage.cached,
                events[0].usage.total
            ),
            (140, 20, 40, 160)
        );
        assert_eq!(events[1].model, "gemini-4-neon-high");
        assert_eq!(
            (
                events[1].usage.input,
                events[1].usage.output,
                events[1].usage.cached,
                events[1].usage.total
            ),
            (60, 5, 50, 65)
        );
    }
}
