//! Sync approved Markdown facts. Pending proposals require explicit opt-in.
//! Local approvals survive network errors. One worker per root performs git
//! I/O, and only local file changes are serialized with store mutations.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Output;

use crate::store::{atomic_write, exclusive_lock, private_dir, vault_dir};

// ─── SyncConfig ───────────────────────────────────────────────────────

const SYNC_CONFIG_FILENAME: &str = "sync.json";
const DEFAULT_BRANCH: &str = "main";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncConfig {
    /// git remote url。None = 未初始化,commit_and_push 只本地 commit 不 push。
    pub remote: Option<String>,

    /// 默认 main。
    #[serde(default = "default_branch")]
    pub branch: String,

    /// 总开关。false 时 is_enabled 返回 false,所有同步操作跳过。
    #[serde(default)]
    pub auto_sync: bool,

    /// approve 后是否自动 push。关掉只本地 commit。
    #[serde(default)]
    pub auto_push: bool,
    /// Include unreviewed proposals and rationale in durable Git history.
    #[serde(default)]
    pub sync_pending: bool,
}

fn default_branch() -> String {
    DEFAULT_BRANCH.into()
}

impl Default for SyncConfig {
    fn default() -> Self {
        Self {
            remote: None,
            branch: default_branch(),
            auto_sync: false,
            auto_push: false,
            sync_pending: false,
        }
    }
}

fn sync_config_path(root: &Path) -> PathBuf {
    private_dir(root).join(SYNC_CONFIG_FILENAME)
}

/// sync.json 是否存在。GUI 用这个做“首次使用/需要初始化”判断。
pub fn has_sync_config(root: &Path) -> bool {
    sync_config_path(root).exists()
}

pub fn load_config(root: &Path) -> Result<SyncConfig> {
    let path = sync_config_path(root);
    let mut cfg = if !path.exists() {
        SyncConfig::default()
    } else {
        let text =
            std::fs::read_to_string(&path).with_context(|| format!("read {}", path.display()))?;
        serde_json::from_str(&text).with_context(|| format!("parse {}", path.display()))?
    };
    // 如果 sync.json 里没配 remote，从 vault/.git/config 里读 origin url
    if cfg.remote.is_none() {
        cfg.remote = read_git_remote(root);
    }
    Ok(cfg)
}

pub fn save_config(root: &Path, cfg: &SyncConfig) -> Result<()> {
    let path = sync_config_path(root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("create dir {}", parent.display()))?;
    }
    let json = serde_json::to_string_pretty(cfg)?;
    let tmp = private_dir(root).join(format!("sync-{}.tmp", ulid::Ulid::new()));
    atomic_write(&tmp, &path, &json)
}

// ─── SyncReport ───────────────────────────────────────────────────────

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SyncReport {
    pub committed: bool,
    pub pulled: bool,
    pub pushed: bool,
    pub reconciled: usize,
    pub initialized: bool,
    #[serde(default)]
    pub skipped_host_local: usize,
    pub skipped_reason: Option<String>,
}

impl SyncReport {
    pub fn skipped(reason: impl Into<String>) -> Self {
        Self {
            committed: false,
            pulled: false,
            pushed: false,
            reconciled: 0,
            initialized: false,
            skipped_host_local: 0,
            skipped_reason: Some(reason.into()),
        }
    }
}

// ─── SyncOpts ─────────────────────────────────────────────────────────

#[derive(Debug, Clone, Default)]
pub struct SyncOpts {
    pub do_pull: bool,
    pub do_push: bool,
    pub message: Option<String>,
}

// ─── git CLI 封装 ─────────────────────────────────────────────────────

/// 跑 `git <args>`，工作目录 = vault_dir(root)。
/// 非 0 退出码 → anyhow error 拼上 stderr。
fn git(root: &Path, args: &[&str]) -> Result<Output> {
    let out = crate::process::command("git")
        .env("GIT_TERMINAL_PROMPT", "0")
        .current_dir(vault_dir(root))
        .args(args)
        .output()
        .with_context(|| format!("git {} (dir={})", args.join(" "), vault_dir(root).display()))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        anyhow::bail!("git {}: {}", args.join(" "), stderr.trim());
    }
    Ok(out)
}

/// 同 git() 但不检查退出码 —— 返回 false 时调用方自行判断。
fn git_ok(root: &Path, args: &[&str]) -> bool {
    crate::process::command("git")
        .env("GIT_TERMINAL_PROMPT", "0")
        .current_dir(vault_dir(root))
        .args(args)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

fn push_origin(root: &Path, branch: &str) -> Result<()> {
    git(root, &["push", "origin", branch]).map(|_| ())
}

/// Ensure the vault repo has a local committer identity and LF preservation when
/// running on headless hosts or CI runners without global Git configuration.
fn ensure_git_identity(root: &Path) {
    let has_value = |key: &str| {
        git(root, &["config", key])
            .map(|o| !String::from_utf8_lossy(&o.stdout).trim().is_empty())
            .unwrap_or(false)
    };
    if !has_value("user.name") {
        let _ = git(root, &["config", "user.name", "Kode Memory"]);
    }
    if !has_value("user.email") {
        let _ = git(root, &["config", "user.email", "kode-memory@localhost"]);
    }
    let _ = git(root, &["config", "commit.gpgsign", "false"]);
    let _ = git(root, &["config", "core.autocrlf", "false"]);
}

/// 检查 vault/ 是否已 git init。
pub fn is_git_repo(root: &Path) -> bool {
    vault_dir(root).join(".git").exists()
}

/// 从 vault/.git/config 里读 [remote "origin"] 的 url。
/// 允许用户直接 `cd vault && git remote add origin <url>` 而不用写 sync.json。
fn read_git_remote(root: &Path) -> Option<String> {
    let git_config = vault_dir(root).join(".git").join("config");
    let text = std::fs::read_to_string(&git_config).ok()?;
    let mut in_origin = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed == "[remote \"origin\"]" {
            in_origin = true;
            continue;
        }
        if in_origin {
            if trimmed.starts_with('[') {
                break; // next section
            }
            if let Some(url) = trimmed.strip_prefix("url = ") {
                return Some(url.trim().to_string());
            }
        }
    }
    None
}

/// git --version 探测。ENOENT(命令不存在)→ 返回带平台安装引导的 error。
pub fn ensure_git_available() -> Result<()> {
    match crate::process::command("git").arg("--version").output() {
        Ok(out) if out.status.success() => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            anyhow::bail!(
                "git 未安装。安装方法:\n\
                 macOS:   brew install git   (或 xcode-select --install)\n\
                 Linux:   sudo apt install git  /  sudo yum install git\n\
                 其他:    https://git-scm.com/downloads"
            );
        }
        Err(e) => Err(anyhow::anyhow!("git --version 失败: {}", e)),
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            anyhow::bail!("git --version 异常退出: {}", stderr.trim());
        }
    }
}

/// sync.json 存在且 auto_sync = true。
pub fn is_enabled(root: &Path) -> bool {
    load_config(root).map(|c| c.auto_sync).unwrap_or(false)
}

// ─── init_repo ────────────────────────────────────────────────────────

fn lock_sync(root: &Path) -> Result<std::fs::File> {
    std::fs::create_dir_all(private_dir(root))?;
    exclusive_lock(&private_dir(root).join("sync.lock"))
}

fn default_enabled() -> SyncConfig {
    SyncConfig {
        auto_sync: true,
        auto_push: true,
        ..Default::default()
    }
}

/// Keep the same repository skeleton as earlier versions so independently
/// initialized machines can still merge without a .gitignore conflict.
/// Excluding drafts locally does not edit or overwrite a user's ignore rules.
fn prepare_repo(root: &Path, branch: &str) -> Result<()> {
    let vault = vault_dir(root);
    std::fs::create_dir_all(vault.join("facts"))?;
    std::fs::create_dir_all(vault.join("pending"))?;
    if !is_git_repo(root) {
        git(root, &["init", "-b", branch])?;
    }
    ensure_git_identity(root);
    let exclude = vault.join(".git/info/exclude");
    if let Some(dir) = exclude.parent().filter(|_| vault.join(".git").is_dir()) {
        std::fs::create_dir_all(dir)?;
        let content = std::fs::read_to_string(&exclude).unwrap_or_default();
        // Drafts and observations are not approved. Keep them out of history
        // unless the owner opts in for drafts; observations are never synced.
        for directory in ["/pending/", "/staged/"] {
            if !content.lines().any(|line| line == directory) {
                use std::io::Write;
                writeln!(
                    std::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(&exclude)?,
                    "\n{directory}"
                )?;
            }
        }
    }
    if !git_ok(root, &["rev-parse", "--verify", "HEAD"]) {
        for (path, data) in [
            (
                ".gitattributes",
                "facts/*.md merge=union\npending/*.md merge=union\n",
            ),
            (
                ".gitignore",
                "# Obsidian 配置是用户私有的,不同步\n.obsidian/\n",
            ),
        ] {
            if !vault.join(path).exists() {
                std::fs::write(vault.join(path), data)?;
            }
        }
        git(root, &["add", ".gitattributes", ".gitignore"])?;
        git(
            root,
            &[
                "commit",
                "-m",
                "kode-memory: init vault repo",
                "--",
                ".gitattributes",
                ".gitignore",
            ],
        )?;
    }
    Ok(())
}

fn set_remote(root: &Path, remote: &str) -> Result<()> {
    let existing = git(root, &["remote", "get-url", "origin"])
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .ok();
    if existing.as_deref() != Some(remote) {
        if existing.is_some() {
            git(root, &["remote", "remove", "origin"])?;
        }
        git(root, &["remote", "add", "origin", remote])?;
    }
    Ok(())
}

pub fn init_repo(root: &Path, remote: &str, branch: &str) -> Result<()> {
    let _lock = lock_sync(root)?;
    ensure_git_available()?;
    prepare_repo(root, branch)?;
    set_remote(root, remote)?;
    save_config(
        root,
        &SyncConfig {
            remote: Some(remote.into()),
            branch: branch.into(),
            ..default_enabled()
        },
    )
}

pub fn auto_init(root: &Path) -> Result<()> {
    let _lock = lock_sync(root)?;
    prepare_repo(root, DEFAULT_BRANCH)?;
    save_config(root, &default_enabled())
}

/// Save options under the same lock as the sync worker. Clearing the remote
/// also clears Git's origin, otherwise load_config would rediscover it.
pub fn configure(
    root: &Path,
    remote: Option<&str>,
    auto_push: Option<bool>,
    auto_sync: Option<bool>,
    sync_pending: Option<bool>,
) -> Result<()> {
    configure_branch(root, remote, None, auto_push, auto_sync, sync_pending)
}

/// Configure the initial branch or adopt the branch already checked out.
pub fn configure_branch(
    root: &Path,
    remote: Option<&str>,
    branch: Option<&str>,
    auto_push: Option<bool>,
    auto_sync: Option<bool>,
    sync_pending: Option<bool>,
) -> Result<()> {
    let _lock = lock_sync(root)?;
    let mut cfg = load_config(root)?;
    if let Some(branch) = branch.filter(|branch| *branch != cfg.branch) {
        anyhow::ensure!(
            !branch.starts_with('-')
                && git_ok(root, &["check-ref-format", &format!("refs/heads/{branch}")]),
            "invalid memory Git branch"
        );
        if is_git_repo(root) {
            let current = git(root, &["symbolic-ref", "--short", "HEAD"])?;
            anyhow::ensure!(
                String::from_utf8_lossy(&current.stdout).trim() == branch,
                "memory Git branch must match the vault's checked-out branch"
            );
        }
        cfg.branch = branch.to_owned();
    }
    if let Some(remote) = remote.map(str::trim) {
        if remote.is_empty() {
            if is_git_repo(root) && git_ok(root, &["remote", "get-url", "origin"]) {
                git(root, &["remote", "remove", "origin"])?;
            }
            cfg.remote = None;
        } else if cfg.remote.as_deref() != Some(remote) || !is_git_repo(root) {
            prepare_repo(root, &cfg.branch)?;
            set_remote(root, remote)?;
            cfg.remote = Some(remote.to_owned());
        }
    }
    cfg.auto_push = auto_push.unwrap_or(cfg.auto_push);
    cfg.auto_sync = auto_sync.unwrap_or(cfg.auto_sync);
    cfg.sync_pending = sync_pending.unwrap_or(cfg.sync_pending);
    save_config(root, &cfg)
}

// ─── Sync orchestration ─────────────────────────────────────────────

/// The compatibility API returns whether a local commit was made. Network
/// errors are propagated for diagnostics. Callers have already saved the verdict.
pub fn commit_and_push(root: &Path, message: &str) -> Result<bool> {
    let report = sync_inner(
        None,
        root,
        &SyncOpts {
            do_pull: false,
            do_push: true,
            message: Some(message.to_owned()),
        },
        false,
        None,
    )?;
    Ok(report.committed)
}

pub fn sync(store: &mut crate::MemoryStore, root: &Path, opts: &SyncOpts) -> Result<SyncReport> {
    sync_inner(Some(store), root, opts, false, None)
}

pub fn sync_once(
    store: &mut crate::MemoryStore,
    root: &Path,
    opts: &SyncOpts,
    remote_override: Option<&str>,
) -> Result<SyncReport> {
    sync_inner(Some(store), root, opts, true, remote_override)
}

/// For async hosts: run on a blocking worker. No GUI mutex is needed, and a
/// temporary SQLite handle is opened only when merging upstream changes.
pub fn sync_background(
    root: &Path,
    opts: &SyncOpts,
    manual: bool,
    remote: Option<&str>,
) -> Result<SyncReport> {
    sync_inner(None, root, opts, manual, remote)
}

fn check_merge_state(root: &Path) -> Result<()> {
    anyhow::ensure!(
        !git_ok(root, &["rev-parse", "-q", "--verify", "MERGE_HEAD"])
            && git(root, &["ls-files", "-u"])?.stdout.is_empty(),
        "unresolved memory merge in {}. Resolve it before syncing again",
        vault_dir(root).display()
    );
    Ok(())
}

/// Explicit opt-out in fact or proposal frontmatter.
pub fn is_host_local(markdown: &str) -> bool {
    let markdown = markdown.trim_start();
    let Some(rest) = markdown
        .strip_prefix("---\n")
        .or_else(|| markdown.strip_prefix("---\r\n"))
    else {
        return false;
    };
    crate::fact::split_frontmatter(rest)
        .ok()
        .and_then(|(yaml, _)| serde_yaml::from_str::<serde_yaml::Value>(yaml).ok())
        .is_some_and(|meta| meta["host_local"].as_bool() == Some(true))
}

/// Warns about common absolute home-directory paths without changing sync policy.
pub fn contains_host_specific_path(markdown: &str) -> bool {
    for prefix in ["/Users/", "/home/", r"C:\Users\", r"c:\Users\"] {
        let separator = prefix.chars().last().unwrap();
        if markdown.match_indices(prefix).any(|(offset, _)| {
            markdown[offset + prefix.len()..]
                .split_once(separator)
                .is_some_and(|(user, _)| {
                    !user.is_empty()
                        && user
                            .chars()
                            .all(|ch| ch.is_alphanumeric() || "._-".contains(ch))
                })
        }) {
            return true;
        }
    }
    false
}

fn commit_local(root: &Path, cfg: &SyncConfig, message: &str, skipped: &mut usize) -> Result<bool> {
    let _lock = exclusive_lock(&private_dir(root).join("vault.lock"))?;
    check_merge_state(root)?;
    let vault = vault_dir(root);
    std::fs::create_dir_all(vault.join("facts"))?;
    let listing = git(
        root,
        &[
            "ls-files", "-z", "--cached", "--others", "--", "facts", "pending",
        ],
    )?;
    let mut excluded = std::collections::BTreeSet::new();
    for path in std::str::from_utf8(&listing.stdout)?.split_terminator('\0') {
        if !path.ends_with(".md") {
            continue;
        }
        let file = vault.join(path);
        if file.symlink_metadata().is_ok_and(|meta| !meta.is_file()) {
            continue;
        }
        match std::fs::read_to_string(file) {
            Ok(markdown) if is_host_local(&markdown) => {
                excluded.insert(path);
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    *skipped = excluded.len();
    for path in &excluded {
        let literal = format!(":(literal){path}");
        git(
            root,
            &["rm", "--cached", "--ignore-unmatch", "--", &literal],
        )?;
    }
    for directory in ["facts", "pending"] {
        if directory == "pending" && !cfg.sync_pending {
            git(
                root,
                &["rm", "--cached", "-r", "--ignore-unmatch", "--", "pending"],
            )?;
            continue;
        }
        std::fs::create_dir_all(vault.join(directory))?;
        let prefix = format!("{directory}/");
        let exclusions: Vec<_> = excluded.iter()
            .filter(|path| path.starts_with(&prefix))
            .map(|path| format!(":(exclude,literal){path}"))
            .collect();
        let mut pathspec = vec!["--", directory];
        pathspec.extend(exclusions.iter().map(String::as_str));
        let mut status = vec!["status", "--porcelain"];
        status.extend(&pathspec);
        let mut untracked = vec!["ls-files", "--others"];
        untracked.extend(&pathspec);
        if !git(root, &status)?.stdout.is_empty()
            || directory == "pending" && !git(root, &untracked)?.stdout.is_empty()
        {
            let mut args = vec!["add", "-A"];
            if directory == "pending" {
                args.push("-f");
            }
            args.extend(pathspec);
            git(root, &args)?;
        }
    }
    let staged = git(
        root,
        &["diff", "--cached", "--name-only", "-z", "--no-renames"],
    )?;
    if staged.stdout.is_empty() {
        return Ok(false);
    }
    anyhow::ensure!(
        staged.stdout.split(|b| *b == 0).all(|path| path.is_empty()
            || path.starts_with(b"facts/")
            || path.starts_with(b"pending/")),
        "memory sync stopped because unrelated files are staged in the vault"
    );
    git(root, &["commit", "-m", message])?;
    Ok(true)
}

fn check_pending_history(root: &Path, upstream: Option<&str>) -> Result<()> {
    // A deletion commit does not make a previous *unpublished* draft safe to
    // push. Reject that history, including commits on a merged side branch.
    let range = upstream
        .map(|reference| format!("{reference}..HEAD"))
        .unwrap_or_else(|| "HEAD".to_owned());
    let changes = git(
        root,
        &[
            "log",
            "--full-history",
            "-m",
            "--no-renames",
            "--diff-filter=ACMT",
            "-1",
            "--format=%H",
            &range,
            "--",
            "pending/",
        ],
    )?;
    anyhow::ensure!(changes.stdout.is_empty(),
        "unpublished Git history contains pending memory proposals. Push stopped. Review the local history or explicitly enable pending sync");
    Ok(())
}

fn check_host_local_history(root: &Path, upstream: Option<&str>) -> Result<()> {
    let range = upstream.map_or_else(|| "HEAD".into(), |reference| format!("{reference}..HEAD"));
    let commits = git(
        root,
        &[
            "log",
            "--full-history",
            "-m",
            "--format=%H",
            "-Ghost_local",
            &range,
            "--",
            "facts/",
            "pending/",
        ],
    )?;
    for commit in std::str::from_utf8(&commits.stdout)?
        .lines()
        .collect::<std::collections::BTreeSet<_>>()
    {
        let paths = git(
            root,
            &[
                "diff-tree",
                "--root",
                "--no-commit-id",
                "-m",
                "-r",
                "--diff-filter=ACMT",
                "--name-only",
                "-z",
                commit,
                "--",
                "facts/",
                "pending/",
            ],
        )?;
        for path in std::str::from_utf8(&paths.stdout)?
            .split_terminator('\0')
            .filter(|path| path.ends_with(".md"))
        {
            let object = format!("{commit}:{path}");
            let markdown = git(root, &["show", &object])?;
            anyhow::ensure!(
                !is_host_local(&String::from_utf8_lossy(&markdown.stdout)),
                "unpublished Git history contains host-local memory. Push stopped. Review the local history"
            );
        }
    }
    Ok(())
}

/// Local status for the desktop panel. Never persist Git stderr: it may
/// contain repository URLs, credentials, filenames or external hook output.
pub fn last_error(root: &Path) -> Option<String> {
    std::fs::read_to_string(private_dir(root).join("sync-error")).ok()
}

/// Last completed Git operation, shared by status readers on this host.
#[derive(Debug, Serialize, Deserialize)]
pub struct SyncSuccess {
    pub at: String,
    pub report: SyncReport,
}

pub fn last_success(root: &Path) -> Option<SyncSuccess> {
    let bytes = std::fs::read(private_dir(root).join("sync-success.json")).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn sync_inner(
    store: Option<&mut crate::MemoryStore>,
    root: &Path,
    opts: &SyncOpts,
    force: bool,
    remote_override: Option<&str>,
) -> Result<SyncReport> {
    let _sync = lock_sync(root)?;
    let result = run_sync(store, root, opts, force, remote_override);
    let status = private_dir(root).join("sync-error");
    match &result {
        Err(error) => {
            let reason = error.to_string();
            let code = if reason.contains("unpublished Git history") {
                "pending_history"
            } else if reason.starts_with("git fetch ") {
                "fetch"
            } else if reason.starts_with("git push ") {
                "push"
            } else if reason.starts_with("invalid memory fact ") {
                "reconcile"
            } else if reason.contains("merge") {
                "merge"
            } else {
                "sync"
            };
            let _ = atomic_write(&status.with_extension("tmp"), &status, code);
        }
        Ok(report) if report.skipped_reason.is_none() && opts.do_push => {
            let _ = std::fs::remove_file(status);
        }
        _ => {}
    }
    if let Ok(report) = &result {
        if report.skipped_reason.is_none()
            && (force || opts.do_pull || report.committed || report.pushed)
        {
            let path = private_dir(root).join("sync-success.json");
            let state = SyncSuccess {
                at: chrono::Utc::now().to_rfc3339(),
                report: report.clone(),
            };
            if let Ok(json) = serde_json::to_string(&state) {
                let _ = atomic_write(&path.with_extension("tmp"), &path, &json);
            }
        }
    }
    result
}

fn run_sync(
    store: Option<&mut crate::MemoryStore>,
    root: &Path,
    opts: &SyncOpts,
    force: bool,
    remote_override: Option<&str>,
) -> Result<SyncReport> {
    let mut report = SyncReport::default();
    let remote = remote_override.map(str::trim).filter(|s| !s.is_empty());
    if let Err(e) = ensure_git_available() {
        return Ok(SyncReport::skipped(format!("git unavailable: {e}")));
    }
    let configured = has_sync_config(root);
    let mut cfg = if configured {
        load_config(root)?
    } else {
        default_enabled()
    };
    if !force && !cfg.auto_sync {
        return Ok(SyncReport::skipped("auto_sync disabled"));
    }
    let remote_change = remote.is_some() && remote != cfg.remote.as_deref();
    if !configured || !is_git_repo(root) || remote_change {
        prepare_repo(root, &cfg.branch)?;
        if let Some(remote) = remote.or(cfg.remote.as_deref()) {
            set_remote(root, remote)?;
            cfg.remote = Some(remote.to_owned());
        }
        save_config(root, &cfg)?;
        cfg = load_config(root)?;
        report.initialized = true;
    } else {
        ensure_git_identity(root);
    }
    check_merge_state(root)?;
    let message = opts.message.as_deref().unwrap_or("kode-memory: auto sync");
    if opts.do_push {
        report.committed = commit_local(root, &cfg, message, &mut report.skipped_host_local)?;
    }
    let should_push = opts.do_push && (cfg.auto_push || force);
    if cfg.remote.is_none() || (!opts.do_pull && !should_push) {
        return Ok(report);
    }

    // Fetch/push may block on slow networks. Only serialize the git worker,
    // never the store or a proposal writer. Retry even with a clean worktree.
    let local_branch = git(root, &["symbolic-ref", "--short", "HEAD"])?;
    anyhow::ensure!(
        String::from_utf8_lossy(&local_branch.stdout).trim() == cfg.branch,
        "vault branch does not match configured memory branch {}",
        cfg.branch
    );
    git(root, &["fetch", "--prune", "origin"])?;
    let reference = format!("refs/remotes/origin/{}", cfg.branch);
    let upstream = git_ok(root, &["show-ref", "--quiet", "--verify", &reference])
        .then_some(reference.as_str());
    let marker = private_dir(root).join("sync-needs-reconcile");
    let needs_merge =
        upstream.is_some_and(|rev| !git_ok(root, &["merge-base", "--is-ancestor", rev, "HEAD"]));
    if needs_merge || marker.exists() {
        let mut own;
        let store = match store {
            Some(store) => store,
            None => {
                own = crate::MemoryStore::open(root)?;
                &mut own
            }
        };
        let _vault = store.lock_vault()?;
        if needs_merge {
            std::fs::write(&marker, b"")?;
            git(
                root,
                &[
                    "merge",
                    "--no-edit",
                    "--allow-unrelated-histories",
                    "--no-overwrite-ignore",
                    &reference,
                ],
            )?;
            report.pulled = true;
        }
        report.reconciled = store.reconcile_locked()?;
        std::fs::remove_file(marker)?;
    }
    if should_push {
        // An upstream created by a previous version may still track pending/.
        if report.pulled && !cfg.sync_pending {
            report.committed |= commit_local(root, &cfg, message, &mut report.skipped_host_local)?;
        }
        if upstream.is_none() || !git_ok(root, &["merge-base", "--is-ancestor", "HEAD", &reference])
        {
            if !cfg.sync_pending {
                check_pending_history(root, upstream)?;
            }
            check_host_local_history(root, upstream)?;
            push_origin(root, &cfg.branch)?;
            report.pushed = true;
        }
    }
    Ok(report)
}

#[cfg(test)]
fn pull_union(root: &Path) -> Result<bool> {
    Ok(sync_background(
        root,
        &SyncOpts {
            do_pull: true,
            ..Default::default()
        },
        false,
        None,
    )?
    .pulled)
}

// ─── tests ────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::MemoryStore;
    use std::sync::Mutex;
    use tempfile::TempDir;

    /// 全局锁:git bare repo 操作在并发测试下有竞态(两个 test 同时 git init --bare
    /// + git push 到独立 temp dir 也可能冲突)。这把锁把涉及 bare repo 的测试串行化。
    static BARE_REPO_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn host_local_facts_and_proposals_stay_on_disk_and_out_of_git() {
        if !has_git() {
            return;
        }
        let root = init_test_root();
        prepare_repo(root.path(), "main").unwrap();
        std::fs::create_dir_all(private_dir(root.path())).unwrap();
        let vault = vault_dir(root.path());
        let private = "---\r\nhost_local: true\r\n---\r\nPrivate fixture\r\n";
        let shared = "---\nhost_local: false\n---\nShared fixture\n";
        std::fs::write(vault.join("facts/private.md"), private).unwrap();
        std::fs::write(vault.join("pending/private.md"), private).unwrap();
        std::fs::write(vault.join("facts/shared.md"), shared).unwrap();
        git(root.path(), &["add", "--", "facts/private.md"]).unwrap();
        let cfg = SyncConfig {
            sync_pending: true,
            ..Default::default()
        };
        let mut skipped = 0;
        assert!(commit_local(root.path(), &cfg, "sync facts", &mut skipped).unwrap());
        assert_eq!(skipped, 2);
        let tracked = git(root.path(), &["ls-tree", "-r", "--name-only", "HEAD"]).unwrap();
        let tracked = String::from_utf8(tracked.stdout).unwrap();
        assert!(tracked.contains("facts/shared.md"));
        assert!(!tracked.contains("private.md"));
        assert_eq!(
            std::fs::read_to_string(vault.join("facts/private.md")).unwrap(),
            private
        );
        assert!(vault.join("pending/private.md").is_file());
        check_host_local_history(root.path(), None).unwrap();
        git(root.path(), &["add", "--", "facts/private.md"]).unwrap();
        git(root.path(), &["commit", "-m", "manual commit"]).unwrap();
        assert!(check_host_local_history(root.path(), None).is_err());
        assert!(contains_host_specific_path("see /Users/example/repo"));
        assert!(contains_host_specific_path(r"see C:\Users\example\repo"));
        assert!(!contains_host_specific_path("see docs/repo"));
    }

    fn init_test_root() -> TempDir {
        let tmp = TempDir::new().unwrap();
        // 确保 vault/ 目录存在,store 打开时会创建
        std::fs::create_dir_all(vault_dir(tmp.path())).unwrap();
        tmp
    }

    fn has_git() -> bool {
        std::process::Command::new("git")
            .arg("--version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    fn bare_remote() -> TempDir {
        let bare = TempDir::new().unwrap();
        assert!(std::process::Command::new("git")
            .args(["init", "--bare", "-b", DEFAULT_BRANCH])
            .current_dir(bare.path())
            .output()
            .unwrap()
            .status
            .success());
        bare
    }

    fn automatic_sync(root: &Path) -> Result<SyncReport> {
        sync_background(
            root,
            &SyncOpts {
                do_pull: true,
                do_push: true,
                message: None,
            },
            false,
            None,
        )
    }

    #[test]
    fn clean_worktree_retries_failed_push_and_reports_real_outcome() {
        if !has_git() {
            return;
        }
        let tmp = init_test_root();
        let bare = bare_remote();
        let root = tmp.path();
        init_repo(root, bare.path().to_str().unwrap(), DEFAULT_BRANCH).unwrap();
        let mut store = MemoryStore::open(root).unwrap();
        let _id = store
            .write_for_test(
                "agent",
                None,
                crate::Scope::Shared,
                "offline draft",
                vec![],
                None,
            )
            .unwrap();
        let missing = tmp.path().join("missing.git");
        git(
            root,
            &[
                "remote",
                "set-url",
                "--push",
                "origin",
                missing.to_str().unwrap(),
            ],
        )
        .unwrap();
        assert!(automatic_sync(root).is_err());
        assert_eq!(last_error(root).as_deref(), Some("push"));
        assert!(git(root, &["status", "--porcelain"])
            .unwrap()
            .stdout
            .is_empty());
        git(
            root,
            &[
                "remote",
                "set-url",
                "--push",
                "origin",
                bare.path().to_str().unwrap(),
            ],
        )
        .unwrap();
        let retry = automatic_sync(root).unwrap();
        assert!(!retry.committed);
        assert!(retry.pushed);
        assert!(last_error(root).is_none());
        assert!(!automatic_sync(root).unwrap().pushed);
        assert_eq!(
            git(root, &["rev-parse", "HEAD"]).unwrap().stdout,
            git(root, &["rev-parse", "origin/main"]).unwrap().stdout
        );
    }

    #[test]
    fn approval_pull_reconciles_even_when_no_store_is_passed() {
        if !has_git() {
            return;
        }
        let bare = bare_remote();
        let a = init_test_root();
        let b = init_test_root();
        for root in [a.path(), b.path()] {
            init_repo(root, bare.path().to_str().unwrap(), DEFAULT_BRANCH).unwrap();
        }
        let mut writer = MemoryStore::open(a.path()).unwrap();
        let mut reader = MemoryStore::open(b.path()).unwrap();
        let id = writer
            .write_for_test("a", None, crate::Scope::Shared, "fromalice", vec![], None)
            .unwrap();
        commit_and_push(a.path(), "new").unwrap();
        reader
            .write_for_test("b", None, crate::Scope::Shared, "frombob", vec![], None)
            .unwrap();
        commit_and_push(b.path(), "approve").unwrap();
        assert_eq!(
            reader.search("fromalice", None, 5, false).unwrap()[0].id,
            id
        );
        writer.deprecate(&id, "updated").unwrap();
        commit_and_push(a.path(), "deprecate").unwrap();
        commit_and_push(b.path(), "retry").unwrap();
        assert!(reader
            .search("fromalice", None, 5, false)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn union_merge_with_invalid_yaml_preserves_index_until_repaired() {
        if !has_git() {
            return;
        }
        let bare = bare_remote();
        let a = init_test_root();
        let b = init_test_root();
        for root in [a.path(), b.path()] {
            init_repo(root, bare.path().to_str().unwrap(), DEFAULT_BRANCH).unwrap();
        }
        let mut writer = MemoryStore::open(a.path()).unwrap();
        let id = writer
            .write_for_test(
                "a",
                None,
                crate::Scope::Shared,
                "cachevalidation",
                vec![],
                None,
            )
            .unwrap();
        automatic_sync(a.path()).unwrap();
        automatic_sync(b.path()).unwrap();
        let reader = MemoryStore::open(b.path()).unwrap();
        let path = |root: &Path| vault_dir(root).join(format!("facts/{id}.md"));
        let original = writer.read(&id).unwrap();
        for (root, confidence) in [(a.path(), 0.9), (b.path(), 0.7)] {
            let mut fact = original.clone();
            fact.meta.confidence = confidence;
            std::fs::write(path(root), fact.to_markdown().unwrap()).unwrap();
        }
        automatic_sync(a.path()).unwrap();
        let error = automatic_sync(b.path()).unwrap_err();
        assert!(error.to_string().contains(&id));
        assert_eq!(last_error(b.path()).as_deref(), Some("reconcile"));
        let marker = private_dir(b.path()).join("sync-needs-reconcile");
        assert!(marker.exists());
        let hits = reader.search("cachevalidation", None, 1, false).unwrap();
        assert_eq!(hits[0].id, id);

        // The next sync retries reconciliation even if there is no new commit upstream.
        std::fs::write(path(b.path()), original.to_markdown().unwrap()).unwrap();
        automatic_sync(b.path()).unwrap();
        assert!(!marker.exists());
        assert!(last_error(b.path()).is_none());
        assert_eq!(
            reader.read(&id).unwrap().meta.confidence,
            original.meta.confidence
        );
    }

    #[test]
    fn pending_is_opt_in_and_opt_out_preserves_local_files() {
        if !has_git() {
            return;
        }
        let bare = bare_remote();
        let tmp = init_test_root();
        let root = tmp.path();
        let draft = vault_dir(root).join("pending/draft.md");
        std::fs::create_dir_all(draft.parent().unwrap()).unwrap();
        std::fs::write(&draft, "private draft").unwrap();
        init_repo(root, bare.path().to_str().unwrap(), DEFAULT_BRANCH).unwrap();
        automatic_sync(root).unwrap();
        assert!(!git_ok(
            root,
            &["cat-file", "-e", "origin/main:pending/draft.md"]
        ));
        configure(root, None, None, None, Some(true)).unwrap();
        automatic_sync(root).unwrap();
        assert!(git_ok(
            root,
            &["cat-file", "-e", "origin/main:pending/draft.md"]
        ));
        std::fs::write(&draft, "edited locally").unwrap();
        configure(root, None, None, None, Some(false)).unwrap();
        automatic_sync(root).unwrap();
        assert!(!git_ok(
            root,
            &["cat-file", "-e", "origin/main:pending/draft.md"]
        ));
        assert_eq!(std::fs::read_to_string(&draft).unwrap(), "edited locally");
        configure(root, Some(""), None, None, None).unwrap();
        assert!(load_config(root).unwrap().remote.is_none());
        assert!(!git_ok(root, &["remote", "get-url", "origin"]));
    }

    #[test]
    fn legacy_unpublished_drafts_do_not_leak_in_commit_history() {
        if !has_git() {
            return;
        }
        let bare = bare_remote();
        let tmp = init_test_root();
        let root = tmp.path();
        init_repo(root, bare.path().to_str().unwrap(), DEFAULT_BRANCH).unwrap();
        let draft = vault_dir(root).join("pending/draft.md");
        std::fs::write(&draft, "old, unpublished").unwrap();
        git(root, &["add", "-f", "pending"]).unwrap();
        git(root, &["commit", "-m", "legacy draft"]).unwrap();
        assert!(automatic_sync(root)
            .unwrap_err()
            .to_string()
            .contains("unpublished Git history"));
        assert!(!git_ok(root, &["rev-parse", "--verify", "origin/main"]));
        assert_eq!(std::fs::read_to_string(draft).unwrap(), "old, unpublished");
    }

    // ── SyncConfig ──

    #[test]
    fn config_roundtrip() {
        let tmp = init_test_root();
        let cfg = SyncConfig {
            remote: Some("git@github.com:me/memory.git".into()),
            branch: "dev".into(),
            auto_sync: true,
            auto_push: false,
            sync_pending: false,
        };
        save_config(tmp.path(), &cfg).unwrap();
        let loaded = load_config(tmp.path()).unwrap();
        assert_eq!(
            loaded.remote.as_deref(),
            Some("git@github.com:me/memory.git")
        );
        assert_eq!(loaded.branch, "dev");
        assert!(loaded.auto_sync);
        assert!(!loaded.auto_push);
    }

    #[test]
    fn config_missing_returns_default() {
        let tmp = init_test_root();
        let cfg = load_config(tmp.path()).unwrap();
        assert!(cfg.remote.is_none());
        assert_eq!(cfg.branch, DEFAULT_BRANCH);
        assert!(!cfg.auto_sync);
        assert!(!cfg.auto_push);
    }

    #[test]
    fn config_not_in_vault() {
        let tmp = init_test_root();
        let cfg = SyncConfig {
            remote: Some("git@example.com:test.git".into()),
            branch: DEFAULT_BRANCH.into(),
            auto_sync: true,
            auto_push: true,
            sync_pending: false,
        };
        save_config(tmp.path(), &cfg).unwrap();
        // .kode/sync.json 不应在 vault/ 下(不会被 git 追踪)
        assert!(!vault_dir(tmp.path()).join(".kode").exists());
        assert!(!vault_dir(tmp.path()).join("sync.json").exists());
    }

    // ── ensure_git_available ──

    #[test]
    fn ensure_git_works_when_git_installed() {
        if !has_git() {
            eprintln!("[test] git not found, skipping");
            return;
        }
        ensure_git_available().unwrap();
    }

    // ── init_repo ──

    #[test]
    fn init_repo_creates_git_and_config() {
        if !has_git() {
            eprintln!("[test] git not found, skipping");
            return;
        }
        let tmp = init_test_root();
        init_repo(
            tmp.path(),
            "git@example.com:test/memory.git",
            DEFAULT_BRANCH,
        )
        .unwrap();

        // .git 存在
        assert!(vault_dir(tmp.path()).join(".git").exists());

        // .gitattributes 含 union
        let ga = std::fs::read_to_string(vault_dir(tmp.path()).join(".gitattributes")).unwrap();
        assert!(ga.contains("facts/*.md merge=union"));
        assert!(ga.contains("pending/*.md merge=union"));

        // remote
        let remote = git(tmp.path(), &["remote", "get-url", "origin"]).unwrap();
        let remote_str = String::from_utf8_lossy(&remote.stdout);
        assert!(remote_str.contains("git@example.com:test/memory.git"));

        // config
        let cfg = load_config(tmp.path()).unwrap();
        assert_eq!(
            cfg.remote.as_deref(),
            Some("git@example.com:test/memory.git")
        );
        assert!(cfg.auto_sync);
        assert!(cfg.auto_push);
    }

    #[test]
    fn init_repo_idempotent() {
        if !has_git() {
            eprintln!("[test] git not found, skipping");
            return;
        }
        let tmp = init_test_root();
        // 两次 init 不应报错
        init_repo(
            tmp.path(),
            "git@example.com:test/memory.git",
            DEFAULT_BRANCH,
        )
        .unwrap();
        init_repo(
            tmp.path(),
            "git@example.com:test/memory.git",
            DEFAULT_BRANCH,
        )
        .unwrap();

        assert!(vault_dir(tmp.path()).join(".git").exists());
    }

    // ── commit_and_push ──

    #[test]
    fn commit_no_changes_returns_false() {
        if !has_git() {
            eprintln!("[test] git not found, skipping");
            return;
        }
        let tmp = init_test_root();
        auto_init(tmp.path()).unwrap();
        // 没有新文件 → 不应 commit
        let pushed = commit_and_push(tmp.path(), "test commit").unwrap();
        assert!(!pushed);
    }

    #[test]
    fn commit_with_changes_returns_true() {
        if !has_git() {
            eprintln!("[test] git not found, skipping");
            return;
        }
        let tmp = init_test_root();
        init_repo(
            tmp.path(),
            "git@example.com:test/memory.git",
            DEFAULT_BRANCH,
        )
        .unwrap();

        // 写一条 fact 文件
        let fact_path = vault_dir(tmp.path())
            .join("facts")
            .join("01JX00000000000000000001.md");
        std::fs::create_dir_all(fact_path.parent().unwrap()).unwrap();
        std::fs::write(&fact_path, "---\nid: 01JX00000000000000000001\nauthor: test\nscope: project:test\ncreated: 2026-06-13T00:00:00Z\nconfidence: 0.9\ntags: []\n---\n\ntest fact").unwrap();

        // auto_push=false,remote 设为不存在 —— commit 成功但 push 会降级
        save_config(
            tmp.path(),
            &SyncConfig {
                remote: Some("git@example.com:test/memory.git".into()),
                branch: DEFAULT_BRANCH.into(),
                auto_sync: true,
                auto_push: false,
                sync_pending: false,
            },
        )
        .unwrap();

        let pushed = commit_and_push(tmp.path(), "test: add fact").unwrap();
        assert!(pushed);

        // 验证有 commit
        let log = git(tmp.path(), &["log", "--oneline"]).unwrap();
        let log_str = String::from_utf8_lossy(&log.stdout);
        assert!(log_str.contains("test: add fact"));
    }

    #[test]
    fn commit_disabled_when_auto_sync_false() {
        if !has_git() {
            eprintln!("[test] git not found, skipping");
            return;
        }
        let tmp = init_test_root();
        init_repo(
            tmp.path(),
            "git@example.com:test/memory.git",
            DEFAULT_BRANCH,
        )
        .unwrap();
        save_config(
            tmp.path(),
            &SyncConfig {
                remote: Some("git@example.com:test/memory.git".into()),
                branch: DEFAULT_BRANCH.into(),
                auto_sync: false,
                auto_push: true,
                sync_pending: false,
            },
        )
        .unwrap();

        // 即使有变更,auto_sync=false 也应跳过
        let fact_path = vault_dir(tmp.path())
            .join("facts")
            .join("01JX00000000000000000002.md");
        std::fs::create_dir_all(fact_path.parent().unwrap()).unwrap();
        std::fs::write(&fact_path, "---\nid: 01JX00000000000000000002\nauthor: test\nscope: project:test\ncreated: 2026-06-13T00:00:00Z\nconfidence: 0.9\ntags: []\n---\n\ntest fact").unwrap();

        let pushed = commit_and_push(tmp.path(), "should not commit").unwrap();
        assert!(!pushed);
    }

    #[test]
    fn commit_handles_no_remote() {
        if !has_git() {
            eprintln!("[test] git not found, skipping");
            return;
        }
        let tmp = init_test_root();
        // init 但不设 remote(直接写空配置)
        git(tmp.path(), &["init"]).unwrap();
        let _ = git(tmp.path(), &["add", ".gitattributes"]);
        let _ = git(tmp.path(), &["add", ".gitignore"]);
        let _ = git(tmp.path(), &["commit", "--allow-empty", "-m", "init"]);
        save_config(
            tmp.path(),
            &SyncConfig {
                remote: None,
                branch: DEFAULT_BRANCH.into(),
                auto_sync: true,
                auto_push: true,
                sync_pending: false,
            },
        )
        .unwrap();

        // 有变更 → 本地 commit,不 push
        let fact_path = vault_dir(tmp.path())
            .join("facts")
            .join("01JX00000000000000000003.md");
        std::fs::create_dir_all(fact_path.parent().unwrap()).unwrap();
        std::fs::write(&fact_path, "---\nid: 01JX00000000000000000003\nauthor: test\nscope: project:test\ncreated: 2026-06-13T00:00:00Z\nconfidence: 0.9\ntags: []\n---\n\ntest fact").unwrap();

        let pushed = commit_and_push(tmp.path(), "local only").unwrap();
        assert!(pushed); // commit 成功了
    }

    // ── pull_union + reconcile ──

    #[test]
    fn pull_union_two_clones_union_merge() {
        if !has_git() {
            eprintln!("[test] git not found, skipping");
            return;
        }
        let _lock = BARE_REPO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let bare = TempDir::new().unwrap();
        // bare repo 作为"中心"
        std::process::Command::new("git")
            .args(["init", "--bare", "-b", DEFAULT_BRANCH])
            .current_dir(bare.path())
            .output()
            .unwrap();

        let bare_path = bare.path().to_string_lossy().into_owned();

        // clone A → 写 facts/a.md → push
        let tmp_a = init_test_root();
        init_repo(tmp_a.path(), &bare_path, DEFAULT_BRANCH).unwrap();
        let facts_a = vault_dir(tmp_a.path()).join("facts");
        std::fs::create_dir_all(&facts_a).unwrap();
        std::fs::write(
            facts_a.join("01JX0000000000000000000A.md"),
            "---\nid: 01JX0000000000000000000A\nauthor: a\nscope: project:test\ncreated: 2026-06-13T00:00:00Z\nconfidence: 0.9\ntags: []\n---\n\nfact A",
        ).unwrap();
        let _ = git(tmp_a.path(), &["add", "facts/"]);
        let _ = git(tmp_a.path(), &["commit", "-m", "A"]);
        let _ = git(tmp_a.path(), &["push", "origin", DEFAULT_BRANCH]);

        // clone B → 写 facts/b.md → push(先 pull A 的内容)
        let tmp_b = init_test_root();
        init_repo(tmp_b.path(), &bare_path, DEFAULT_BRANCH).unwrap();
        // B 需要先拉 A 的初始 commit,否则 push 会 non-fast-forward
        let _ = pull_union(tmp_b.path());
        let facts_b = vault_dir(tmp_b.path()).join("facts");
        std::fs::create_dir_all(&facts_b).unwrap();
        std::fs::write(
            facts_b.join("01JX0000000000000000000B.md"),
            "---\nid: 01JX0000000000000000000B\nauthor: b\nscope: project:test\ncreated: 2026-06-13T00:00:00Z\nconfidence: 0.9\ntags: []\n---\n\nfact B",
        ).unwrap();
        let _ = git(tmp_b.path(), &["add", "facts/"]);
        let _ = git(tmp_b.path(), &["commit", "-m", "B"]);
        let _ = git(tmp_b.path(), &["push", "origin", DEFAULT_BRANCH]);

        // A pull → 拿到 B 的文件 → reconcile
        let pulled = pull_union(tmp_a.path()).unwrap();
        assert!(pulled, "A should have pulled B's commit");

        // reconcile 后索引含两条(MemoryStore::open 已自动 reconcile)
        let store = MemoryStore::open(tmp_a.path()).unwrap();
        let count = store.count().unwrap();
        assert!(count >= 2, "should have both facts indexed, got {}", count);
    }

    #[test]
    fn sync_pull_triggers_reconcile() {
        if !has_git() {
            eprintln!("[test] git not found, skipping");
            return;
        }
        let _lock = BARE_REPO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let bare = TempDir::new().unwrap();
        std::process::Command::new("git")
            .args(["init", "--bare", "-b", DEFAULT_BRANCH])
            .current_dir(bare.path())
            .output()
            .unwrap();
        let bare_path = bare.path().to_string_lossy().into_owned();

        // 一台机 create+push
        let tmp_a = init_test_root();
        init_repo(tmp_a.path(), &bare_path, DEFAULT_BRANCH).unwrap();
        let facts_a = vault_dir(tmp_a.path()).join("facts");
        std::fs::create_dir_all(&facts_a).unwrap();
        std::fs::write(
            facts_a.join("01JXSYNC000000000000000001.md"),
            "---\nid: 01JXSYNC000000000000000001\nauthor: sync\nscope: project:sync\ncreated: 2026-06-13T00:00:00Z\nconfidence: 0.9\ntags: []\n---\n\nsync fact",
        ).unwrap();
        let _ = git(tmp_a.path(), &["add", "facts/"]);
        let _ = git(tmp_a.path(), &["commit", "-m", "seed"]);
        let _ = git(tmp_a.path(), &["push", "origin", DEFAULT_BRANCH]);

        // 另一台机:先 open store,再手动把 pull 来的文件写入 facts/ 模拟 git pull 的效果
        let tmp_b = init_test_root();
        let mut store_b = MemoryStore::open(tmp_b.path()).unwrap();
        // init_repo 后 vault/ 已 git init + 设了 remote
        init_repo(tmp_b.path(), &bare_path, DEFAULT_BRANCH).unwrap();

        // sync do_pull——pull_union 会从 bare fetch 到 A 的提交并 merge
        let report = sync(
            &mut store_b,
            tmp_b.path(),
            &SyncOpts {
                do_pull: true,
                do_push: false,
                message: None,
            },
        )
        .unwrap();
        assert!(report.pulled, "should have pulled new commits");
        assert!(
            report.reconciled >= 1,
            "reconcile should have indexed the pulled fact, got {}",
            report.reconciled
        );
    }

    // ── 降级路径 ──

    #[test]
    fn is_enabled_false_when_no_config() {
        let tmp = init_test_root();
        assert!(!is_enabled(tmp.path()));
    }

    #[test]
    fn is_enabled_respects_auto_sync() {
        let tmp = init_test_root();
        save_config(
            tmp.path(),
            &SyncConfig {
                remote: Some("git@example.com:test.git".into()),
                branch: DEFAULT_BRANCH.into(),
                auto_sync: false,
                auto_push: true,
                sync_pending: false,
            },
        )
        .unwrap();
        assert!(!is_enabled(tmp.path()));

        save_config(
            tmp.path(),
            &SyncConfig {
                remote: Some("git@example.com:test.git".into()),
                branch: DEFAULT_BRANCH.into(),
                auto_sync: true,
                auto_push: false,
                sync_pending: false,
            },
        )
        .unwrap();
        assert!(is_enabled(tmp.path()));
    }

    #[test]
    fn sync_skips_when_disabled() {
        let tmp = init_test_root();
        save_config(
            tmp.path(),
            &SyncConfig {
                remote: Some("git@example.com:test.git".into()),
                branch: DEFAULT_BRANCH.into(),
                auto_sync: false,
                auto_push: true,
                sync_pending: false,
            },
        )
        .unwrap();

        let mut store = MemoryStore::open(tmp.path()).unwrap();
        let report = sync(
            &mut store,
            tmp.path(),
            &SyncOpts {
                do_pull: true,
                do_push: false,
                message: None,
            },
        )
        .unwrap();
        assert!(report.skipped_reason.is_some());
        assert!(!report.pulled);
        assert!(!report.pushed);
    }

    #[test]
    fn sync_once_ignores_auto_sync_disabled() {
        if !has_git() {
            eprintln!("[test] git not found, skipping");
            return;
        }
        let tmp = init_test_root();
        let bare = TempDir::new().unwrap();
        assert!(std::process::Command::new("git")
            .args(["init", "--bare", "-b", DEFAULT_BRANCH])
            .current_dir(bare.path())
            .output()
            .unwrap()
            .status
            .success());
        let remote = bare.path().to_str().unwrap();
        init_repo(tmp.path(), remote, DEFAULT_BRANCH).unwrap();
        save_config(
            tmp.path(),
            &SyncConfig {
                remote: Some(remote.into()),
                branch: DEFAULT_BRANCH.into(),
                auto_sync: false,
                auto_push: true,
                sync_pending: false,
            },
        )
        .unwrap();

        let mut store = MemoryStore::open(tmp.path()).unwrap();
        let report = sync_once(
            &mut store,
            tmp.path(),
            &SyncOpts {
                do_pull: true,
                do_push: false,
                message: None,
            },
            None,
        )
        .unwrap();

        assert!(report.skipped_reason.is_none());
        assert!(!report.initialized);
    }

    #[test]
    fn sync_auto_initializes_when_no_config() {
        if !has_git() {
            eprintln!("[test] git not found, skipping");
            return;
        }
        let tmp = init_test_root();
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        let report = sync(
            &mut store,
            tmp.path(),
            &SyncOpts {
                do_pull: true,
                do_push: false,
                message: None,
            },
        )
        .unwrap();

        assert!(report.initialized, "first sync should auto-init repo");
        assert!(report.skipped_reason.is_none());
        assert!(is_git_repo(tmp.path()));
        assert!(vault_dir(tmp.path()).join(".gitattributes").exists());
        assert!(vault_dir(tmp.path()).join(".gitignore").exists());
        let cfg = load_config(tmp.path()).unwrap();
        assert!(cfg.auto_sync);
        assert!(cfg.auto_push);
    }

    #[test]
    fn sync_once_with_remote_override_initializes_and_pushes() {
        if !has_git() {
            eprintln!("[test] git not found, skipping");
            return;
        }
        let _lock = BARE_REPO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let bare = TempDir::new().unwrap();
        std::process::Command::new("git")
            .args(["init", "--bare", "-b", DEFAULT_BRANCH])
            .current_dir(bare.path())
            .output()
            .unwrap();
        let remote = bare.path().to_string_lossy().into_owned();

        let tmp = init_test_root();
        let fact_path = vault_dir(tmp.path())
            .join("facts")
            .join("01JXREMOTE0000000000000001.md");
        std::fs::create_dir_all(fact_path.parent().unwrap()).unwrap();
        std::fs::write(
            &fact_path,
            "---\nid: 01JXREMOTE0000000000000001\nauthor: test\nscope: project:test\ncreated: 2026-06-13T00:00:00Z\nconfidence: 0.9\ntags: []\n---\n\nremote sync fact",
        )
        .unwrap();

        let mut store = MemoryStore::open(tmp.path()).unwrap();
        let report = sync_once(
            &mut store,
            tmp.path(),
            &SyncOpts {
                do_pull: true,
                do_push: true,
                message: Some("manual sync".into()),
            },
            Some(&remote),
        )
        .unwrap();

        assert!(report.initialized, "first sync should initialize the repo");
        assert!(report.pushed, "manual sync should push to remote");
        let cfg = load_config(tmp.path()).unwrap();
        assert_eq!(cfg.remote.as_deref(), Some(remote.as_str()));

        let remote_head = std::process::Command::new("git")
            .args([
                "--git-dir",
                bare.path().to_str().unwrap(),
                "rev-parse",
                "refs/heads/main",
            ])
            .output()
            .unwrap();
        assert!(
            remote_head.status.success(),
            "remote branch should exist after push"
        );
    }

    #[test]
    fn sync_once_force_pushes_when_auto_push_disabled() {
        if !has_git() {
            eprintln!("[test] git not found, skipping");
            return;
        }
        let _lock = BARE_REPO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let bare = TempDir::new().unwrap();
        std::process::Command::new("git")
            .args(["init", "--bare", "-b", DEFAULT_BRANCH])
            .current_dir(bare.path())
            .output()
            .unwrap();
        let remote = bare.path().to_string_lossy().into_owned();

        let tmp = init_test_root();
        init_repo(tmp.path(), &remote, DEFAULT_BRANCH).unwrap();
        save_config(
            tmp.path(),
            &SyncConfig {
                remote: Some(remote.clone()),
                branch: DEFAULT_BRANCH.into(),
                auto_sync: false,
                auto_push: false,
                sync_pending: false,
            },
        )
        .unwrap();

        let fact_path = vault_dir(tmp.path())
            .join("facts")
            .join("01JXFORCE0000000000000001.md");
        std::fs::create_dir_all(fact_path.parent().unwrap()).unwrap();
        std::fs::write(
            &fact_path,
            "---\nid: 01JXFORCE0000000000000001\nauthor: test\nscope: project:test\ncreated: 2026-06-13T00:00:00Z\nconfidence: 0.9\ntags: []\n---\n\nforce push fact",
        )
        .unwrap();

        let mut store = MemoryStore::open(tmp.path()).unwrap();
        let report = sync_once(
            &mut store,
            tmp.path(),
            &SyncOpts {
                do_pull: true,
                do_push: true,
                message: Some("manual sync".into()),
            },
            None,
        )
        .unwrap();

        assert!(report.pushed, "manual sync should ignore auto_push=false");
        assert!(report.skipped_reason.is_none());
    }

    // ── auto_init ──

    #[test]
    fn commit_and_push_auto_init_when_no_config() {
        if !has_git() {
            eprintln!("[test] git not found, skipping");
            return;
        }
        let tmp = init_test_root();

        // 写入一条 fact(模拟 approve 后的状态)
        let fact_path = vault_dir(tmp.path())
            .join("facts")
            .join("01JXAUTO000000000000000001.md");
        std::fs::create_dir_all(fact_path.parent().unwrap()).unwrap();
        std::fs::write(&fact_path, "---\nid: 01JXAUTO000000000000000001\nauthor: test\nscope: project:test\ncreated: 2026-06-13T00:00:00Z\nconfidence: 0.9\ntags: []\n---\n\nauto-init test").unwrap();

        // 没有任何 sync.json → commit_and_push 应自动初始化
        let pushed = commit_and_push(tmp.path(), "auto: first approve").unwrap();
        assert!(pushed, "should auto-init and commit");

        // 验证 git repo 已创建
        assert!(is_git_repo(tmp.path()));
        assert!(vault_dir(tmp.path()).join(".gitattributes").exists());
        assert!(vault_dir(tmp.path()).join(".gitignore").exists());

        // 验证 sync.json 已创建
        let cfg = load_config(tmp.path()).unwrap();
        assert!(cfg.auto_sync);
        assert!(cfg.auto_push, "auto_init should enable auto_push");
        assert!(cfg.remote.is_none());

        // 验证有 commit
        let log = git(tmp.path(), &["log", "--oneline"]).unwrap();
        let log_str = String::from_utf8_lossy(&log.stdout);
        assert!(log_str.contains("auto: first approve"));

        // 第二次 commit 不应重复 init
        std::fs::write(&fact_path, "---\nid: 01JXAUTO000000000000000001\nauthor: test\nscope: project:test\ncreated: 2026-06-13T00:00:00Z\nconfidence: 0.9\ntags: []\n---\n\nupdated").unwrap();
        let pushed2 = commit_and_push(tmp.path(), "auto: second approve").unwrap();
        assert!(pushed2);
    }
}
