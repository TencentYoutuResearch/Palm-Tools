//! Git worktree lifecycle: every worktree of every repository Kode knows,
//! whether Kode, Maestro or a shell made it.
//!
//! Repositories come from workspace directories, session cwds and the
//! `worktree-ledger` document, deduplicated by `git rev-parse
//! --git-common-dir`. Whether a worktree's work already reached its base is
//! decided in four layers, cheapest first, so squash, cherry-pick and rebase
//! merges that rewrite SHAs are still recognised: a merged MR, plain ancestry,
//! `git cherry` patch ids, and finally `git merge-tree --write-tree`, whose
//! result equals the base tree when the base already holds every change (also
//! after the base moved on). The same test against the primary checkout's
//! HEAD tells whether the user's main directory has the change yet.
//!
//! Metadata is kept twice: in worktree-scoped git config (`kode.*`, so other
//! tools can read it) and in the ledger, which survives the directory being
//! deleted. Removing a worktree with local changes (including ignored files)
//! or unmerged work requires confirmation for that named worktree. Primary
//! fast-forward sync does not overwrite local changes or ignored files.
use super::{integrations, model::{now, valid_id}, Hub};
use anyhow::{bail, Context, Result};
use kode_core::process::HideConsole;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
    time::{Duration, Instant},
};

const LEDGER: &str = "worktree-ledger";
const MAX_DIRTY_FILES: usize = 50;
const MAX_CANDIDATES: usize = 512;
const MAX_REQUESTS: usize = 1000;
const SCAN_CONCURRENCY: usize = 8;
const FETCH_TIMEOUT: Duration = Duration::from_secs(30);
/// Background maintenance waits for startup traffic, then runs this often.
pub(super) const MAINTENANCE_DELAY: Duration = Duration::from_secs(120);
pub(super) const MAINTENANCE_INTERVAL: Duration = Duration::from_secs(15 * 60);
pub const MERGE_POLICIES: &[&str] = &["sync_primary", "mr_only"];
/// Ledger writes are read-modify-write; only this module writes the ledger.
static LEDGER_GATE: Mutex<()> = Mutex::new(());

fn parallel_map<T, R, F>(items: Vec<T>, worker: F) -> Vec<R>
where
    T: Send,
    R: Send,
    F: Fn(usize, T) -> R + Sync,
{
    let total = items.len();
    if total <= 1 {
        return items.into_iter().enumerate().map(|(i, item)| worker(i, item)).collect();
    }
    let workers = total.min(SCAN_CONCURRENCY);
    let queue = Mutex::new(items.into_iter().enumerate().collect::<VecDeque<_>>());
    let results = Mutex::new(Vec::with_capacity(total));
    std::thread::scope(|scope| {
        for _ in 0..workers {
            let queue = &queue;
            let results = &results;
            let worker = &worker;
            scope.spawn(move || loop {
                let next = queue.lock().unwrap_or_else(|p| p.into_inner()).pop_front();
                let Some((idx, item)) = next else { break };
                let out = worker(idx, item);
                results.lock().unwrap_or_else(|p| p.into_inner()).push((idx, out));
            });
        }
    });
    let mut collected = results.into_inner().unwrap_or_else(|p| p.into_inner());
    collected.sort_by_key(|(idx, _)| *idx);
    collected.into_iter().map(|(_, out)| out).collect()
}

// ---- git ------------------------------------------------------------------

struct Output {
    code: Option<i32>,
    stdout: String,
    stderr: String,
}
impl Output {
    fn ok(&self) -> bool {
        self.code == Some(0)
    }
}

fn command(dir: &Path, args: &[&str]) -> Command {
    let mut command = Command::new("git").hide_console();
    command
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        // Scans must not take the index lock from the user's own git.
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("LC_ALL", "C")
        .stdin(Stdio::null());
    command
}

fn output(output: std::process::Output) -> Output {
    Output {
        code: output.status.code(),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).trim().to_owned(),
    }
}

fn run(dir: &Path, args: &[&str]) -> Result<Output> {
    Ok(output(command(dir, args).output().context("git is not available")?))
}

fn run_with_timeout(dir: &Path, args: &[&str], timeout: Duration) -> Result<Output> {
    let mut child = command(dir, args).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().context("git is not available")?;
    let deadline = Instant::now() + timeout;
    loop {
        if child.try_wait()?.is_some() {
            return Ok(output(child.wait_with_output()?));
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            bail!("git {} timed out", args.first().unwrap_or(&""));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn git(dir: &Path, args: &[&str]) -> Result<String> {
    let out = run(dir, args)?;
    if !out.ok() {
        bail!("git {} failed: {}", args.first().unwrap_or(&""), out.stderr);
    }
    Ok(out.stdout.trim_end_matches(['\n', '\r']).to_owned())
}

fn git_ok(dir: &Path, args: &[&str]) -> bool {
    run(dir, args).is_ok_and(|out| out.ok())
}

fn git_opt(dir: &Path, args: &[&str]) -> Option<String> {
    git(dir, args).ok().map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

fn resolve(dir: &Path, rev: &str) -> Option<String> {
    git_opt(dir, &["rev-parse", "--verify", "--quiet", &format!("{rev}^{{commit}}")])
}

fn is_ancestor(dir: &Path, commit: &str, of: &str) -> bool {
    git_ok(dir, &["merge-base", "--is-ancestor", commit, of])
}

fn count(dir: &Path, args: &[&str]) -> u64 {
    git_opt(dir, args).and_then(|s| s.parse().ok()).unwrap_or(0)
}

/// `(behind, ahead)` of `head` against `base`.
fn divergence(dir: &Path, base: &str, head: &str) -> (u64, u64) {
    let text = git_opt(dir, &["rev-list", "--left-right", "--count", &format!("{base}...{head}")]).unwrap_or_default();
    let mut parts = text.split_whitespace().map(|n| n.parse().unwrap_or(0));
    (parts.next().unwrap_or(0), parts.next().unwrap_or(0))
}

fn valid_branch(dir: &Path, branch: &str) -> Result<()> {
    if branch.is_empty() || branch.len() > 200 || branch.starts_with('-') || !git_ok(dir, &["check-ref-format", "--branch", branch]) {
        bail!("invalid branch name '{branch}'");
    }
    Ok(())
}

/// Paths named by `git status --porcelain -z` (both sides of a rename).
fn status_paths(dir: &Path) -> Result<Vec<String>> {
    let text = git(dir, &["status", "--porcelain=v1", "-z", "--untracked-files=normal"])?;
    let mut paths = vec![];
    let mut tokens = text.split('\0').filter(|t| !t.is_empty());
    while let Some(entry) = tokens.next() {
        if entry.len() < 4 {
            continue;
        }
        let (code, path) = entry.split_at(3);
        paths.push(path.to_owned());
        if code.contains('R') || code.contains('C') {
            if let Some(original) = tokens.next() {
                paths.push(original.to_owned());
            }
        }
    }
    Ok(paths)
}

/// Dirty paths the move from HEAD to `target` would overwrite. An untracked
/// directory (`dir/`) covers everything beneath it.
fn dirty_conflicts(dir: &Path, dirty: &[String], target: &str) -> Vec<String> {
    if dirty.is_empty() {
        return vec![];
    }
    let incoming = git(dir, &["diff", "--name-only", "-z", "HEAD", target]).unwrap_or_default();
    let incoming: Vec<&str> = incoming.split('\0').filter(|p| !p.is_empty()).collect();
    let mut conflicts: Vec<String> = dirty
        .iter()
        .filter(|path| incoming.iter().any(|file| file == path || (path.ends_with('/') && file.starts_with(path.as_str()))))
        .cloned()
        .collect();
    conflicts.sort();
    conflicts.dedup();
    conflicts
}

fn patch_ids(dir: &Path, input: &[u8]) -> Vec<String> {
    if input.is_empty() {
        return vec![];
    }
    let Ok(mut child) = command(dir, &["patch-id", "--stable"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return vec![];
    };
    if let Some(mut stdin) = child.stdin.take() {
        use std::io::Write;
        let _ = stdin.write_all(input);
    }
    let Ok(out) = child.wait_with_output() else {
        return vec![];
    };
    if !out.status.success() {
        return vec![];
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| line.split_whitespace().next().map(str::to_owned))
        .collect()
}

/// Combined squash patch-id fallback when later commits on `target` edited the
/// same files and `merge-tree` therefore hits a 3-way conflict.
fn squash_patch_merged(dir: &Path, head: &str, target: &str, cache: Option<&RepoRefs>) -> bool {
    let Some(mb) = git_opt(dir, &["merge-base", target, head]) else {
        return false;
    };
    if mb == head {
        return false;
    }
    let Ok(diff_out) = command(dir, &["diff", "--binary", &mb, head]).output() else {
        return false;
    };
    if !diff_out.status.success() || diff_out.stdout.is_empty() {
        return false;
    }
    let Some(combined_id) = patch_ids(dir, &diff_out.stdout).into_iter().next() else {
        return false;
    };
    if let Some(cache) = cache {
        return cache.range_contains_patch(dir, &mb, target, &combined_id);
    }
    let range = format!("{mb}..{target}");
    let Ok(log_out) = command(dir, &["log", "--no-merges", "--max-count=200", "-p", "--binary", &range]).output() else {
        return false;
    };
    if !log_out.status.success() || log_out.stdout.is_empty() {
        return false;
    }
    patch_ids(dir, &log_out.stdout).iter().any(|id| id == &combined_id)
}

/// The four-layer "already merged" test of `head` against `target`. MR state
/// is the caller's first layer; this is ancestry, patch ids, then the tree a
/// three-way merge would produce (plus combined squash patch-id when later
/// base commits touched the same files).
fn merged_into_cached(dir: &Path, head: &str, target: &str, base_commit: Option<&str>, cache: Option<&RepoRefs>) -> Option<&'static str> {
    if head.is_empty() || target.is_empty() {
        return None;
    }
    if base_commit != Some(head) && is_ancestor(dir, head, target) {
        return Some("ancestor");
    }
    if let Ok(out) = run(dir, &["cherry", target, head]) {
        let lines: Vec<&str> = out.stdout.lines().filter(|l| !l.trim().is_empty()).collect();
        if out.ok() && !lines.is_empty() && lines.iter().all(|l| l.starts_with("- ")) {
            return Some("cherry");
        }
    }
    if let Ok(out) = run(dir, &["merge-tree", "--write-tree", target, head]) {
        let tree = out.stdout.lines().next().map(str::trim).unwrap_or_default();
        let target_tree = match cache {
            Some(c) => c.tree_of(dir, target),
            None => git_opt(dir, &["rev-parse", &format!("{target}^{{tree}}")]),
        };
        if out.code == Some(0) && !tree.is_empty() && target_tree.as_deref() == Some(tree) {
            return Some("merge_tree");
        }
    }
    if squash_patch_merged(dir, head, target, cache) {
        return Some("merge_tree");
    }
    None
}

// ---- paths and settings ----------------------------------------------------

fn normal(path: &Path) -> PathBuf {
    if let Ok(real) = std::fs::canonicalize(path) {
        return kode_core::pty::simplify_windows_path(&real);
    }
    let mut suffix = Vec::new();
    let mut cur = path;
    while let (Some(parent), Some(name)) = (cur.parent(), cur.file_name()) {
        suffix.push(name.to_os_string());
        if let Ok(real_parent) = std::fs::canonicalize(parent) {
            let mut out = kode_core::pty::simplify_windows_path(&real_parent);
            for part in suffix.into_iter().rev() {
                out.push(part);
            }
            return out;
        }
        cur = parent;
    }
    if cfg!(windows) {
        kode_core::pty::simplify_windows_path(&PathBuf::from(path.to_string_lossy().replace('/', "\\")))
    } else {
        path.to_path_buf()
    }
}

fn key(path: &Path) -> String {
    normal(path).to_string_lossy().into_owned()
}

/// Where Kode creates worktrees: the configured directory (`~/` expands to
/// the home directory) or the platform data directory. Never a temp dir.
pub fn effective_root_dir(settings: &integrations::Settings) -> PathBuf {
    let home = dirs::home_dir().unwrap_or_default();
    let raw = settings.worktree_root_dir.trim();
    if !raw.is_empty() {
        if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\").filter(|_| cfg!(windows))) {
            return home.join(rest);
        }
        return PathBuf::from(raw);
    }
    if cfg!(windows) {
        if let Some(local) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            return PathBuf::from(local).join("kode").join("worktrees");
        }
    }
    home.join(".local").join("share").join("kode").join("worktrees")
}

fn temp_roots() -> Vec<PathBuf> {
    let temp = std::env::temp_dir();
    vec![PathBuf::from("/tmp"), PathBuf::from("/private/tmp"), normal(&temp), temp]
}

fn is_ephemeral(path: &Path, temps: &[PathBuf]) -> bool {
    temps.iter().any(|root| path.starts_with(root))
}

fn slug(text: &str, fallback: &str) -> String {
    let mut out = String::new();
    for c in text.chars() {
        let c = if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '-' };
        if !(c == '-' && out.ends_with('-')) {
            out.push(c);
        }
    }
    let out: String = out.trim_matches(|c| c == '-' || c == '.').chars().take(64).collect();
    if out.is_empty() { fallback.to_owned() } else { out }
}

/// The linked worktree `path` lives in: the nearest ancestor whose `.git` is
/// a file. `None` for primary checkouts and non-repositories.
pub(crate) fn linked_root(path: &Path) -> Option<PathBuf> {
    let dot_git = path.ancestors().map(|dir| dir.join(".git")).find(|git| git.exists())?;
    dot_git.is_file().then(|| dot_git.parent().map(Path::to_path_buf)).flatten()
}

// ---- metadata and ledger ---------------------------------------------------

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Mr {
    pub iid: Option<String>,
    pub url: String,
    pub state: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Meta {
    base_branch: Option<String>,
    base_commit: Option<String>,
    owner_session_id: Option<String>,
    task_id: Option<String>,
    purpose: Option<String>,
    merge_policy: Option<String>,
    mr_iid: Option<String>,
    mr_url: Option<String>,
    mr_state: Option<String>,
    created_at: Option<u64>,
}
impl Meta {
    fn pairs(&self) -> [(&'static str, Option<String>); 10] {
        [
            ("baseBranch", self.base_branch.clone()),
            ("baseCommit", self.base_commit.clone()),
            ("ownerSession", self.owner_session_id.clone()),
            ("taskId", self.task_id.clone()),
            ("purpose", self.purpose.clone()),
            ("mergePolicy", self.merge_policy.clone()),
            ("mrIid", self.mr_iid.clone()),
            ("mrUrl", self.mr_url.clone()),
            ("mrState", self.mr_state.clone()),
            ("createdAt", self.created_at.map(|t| t.to_string())),
        ]
    }
    fn from_config(text: &str) -> Self {
        let mut meta = Self::default();
        for line in text.lines() {
            let Some((name, value)) = line.split_once(' ') else { continue };
            let value = Some(value.trim().to_owned()).filter(|v| !v.is_empty());
            match name.to_ascii_lowercase().as_str() {
                "kode.basebranch" => meta.base_branch = value,
                "kode.basecommit" => meta.base_commit = value,
                "kode.ownersession" => meta.owner_session_id = value,
                "kode.taskid" => meta.task_id = value,
                "kode.purpose" => meta.purpose = value,
                "kode.mergepolicy" => meta.merge_policy = value,
                "kode.mriid" => meta.mr_iid = value,
                "kode.mrurl" => meta.mr_url = value,
                "kode.mrstate" => meta.mr_state = value,
                "kode.createdat" => meta.created_at = value.and_then(|v| v.parse().ok()),
                _ => {}
            }
        }
        meta
    }
    /// Fields of `self`, falling back to `other`'s.
    fn or(self, other: &Meta) -> Meta {
        Meta {
            base_branch: self.base_branch.or_else(|| other.base_branch.clone()),
            base_commit: self.base_commit.or_else(|| other.base_commit.clone()),
            owner_session_id: self.owner_session_id.or_else(|| other.owner_session_id.clone()),
            task_id: self.task_id.or_else(|| other.task_id.clone()),
            purpose: self.purpose.or_else(|| other.purpose.clone()),
            merge_policy: self.merge_policy.or_else(|| other.merge_policy.clone()),
            mr_iid: self.mr_iid.or_else(|| other.mr_iid.clone()),
            mr_url: self.mr_url.or_else(|| other.mr_url.clone()),
            mr_state: self.mr_state.or_else(|| other.mr_state.clone()),
            created_at: self.created_at.or(other.created_at),
        }
    }
    fn is_empty(&self) -> bool {
        self == &Meta::default()
    }
    fn mr(&self) -> Option<Mr> {
        let url = self.mr_url.clone()?;
        Some(Mr { iid: self.mr_iid.clone(), url, state: self.mr_state.clone() })
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct Row {
    #[serde(flatten)]
    meta: Meta,
    common_dir: Option<String>,
    primary_path: Option<String>,
    branch: Option<String>,
    updated_at: Option<u64>,
    last_head: Option<String>,
    last_lifecycle: Option<String>,
    last_reminded_key: Option<String>,
}

fn read_ledger(hub: &Hub) -> Result<(u64, Value)> {
    let document = hub.store.document(LEDGER)?;
    let revision = document["revision"].as_u64().unwrap_or(0);
    let mut value = document["value"].clone();
    if !value.is_object() {
        value = json!({"version": 1});
    }
    for table in ["worktrees", "repos", "requests"] {
        if !value[table].is_object() {
            value[table] = json!({});
        }
    }
    Ok((revision, value))
}

fn update_ledger<T>(hub: &Hub, change: impl FnOnce(&mut Value) -> T) -> Result<T> {
    let _gate = LEDGER_GATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let (revision, mut value) = read_ledger(hub)?;
    let before = value.clone();
    let result = change(&mut value);
    if value != before {
        hub.store.save_document(LEDGER, revision, value)?;
    }
    Ok(result)
}

fn row(ledger: &Value, path: &str) -> Option<Row> {
    serde_json::from_value(ledger["worktrees"].get(path)?.clone()).ok()
}

fn put_row(ledger: &mut Value, path: &str, row: &Row) {
    ledger["worktrees"][path] = serde_json::to_value(row).unwrap_or_default();
}

fn read_config(dir: &Path, enabled: bool) -> Meta {
    // Without the extension `--worktree` reads the shared config, which
    // would give every worktree the same metadata.
    if !enabled || !dir.is_dir() {
        return Meta::default();
    }
    Meta::from_config(&git(dir, &["config", "--worktree", "--get-regexp", r"^kode\."]).unwrap_or_default())
}

fn write_config(dir: &Path, meta: &Meta) -> Result<()> {
    git(dir, &["config", "extensions.worktreeConfig", "true"])?;
    for (name, value) in meta.pairs() {
        let name = format!("kode.{name}");
        match value {
            Some(value) => {
                git(dir, &["config", "--worktree", &name, &value])?;
            }
            None => {
                let _ = run(dir, &["config", "--worktree", "--unset-all", &name]);
            }
        }
    }
    Ok(())
}

// ---- repositories ----------------------------------------------------------

#[derive(Clone, Debug, Default)]
struct Listed {
    path: PathBuf,
    head: String,
    branch: Option<String>,
    bare: bool,
    locked: Option<String>,
    prunable: Option<String>,
}

fn parse_list(text: &str) -> Vec<Listed> {
    let mut rows = vec![];
    let mut current: Option<Listed> = None;
    for line in text.lines().chain(std::iter::once("")) {
        if line.is_empty() {
            rows.extend(current.take());
            continue;
        }
        let (word, rest) = line.split_once(' ').unwrap_or((line, ""));
        if word == "worktree" {
            rows.extend(current.take());
            current = Some(Listed { path: normal(Path::new(rest)), ..Default::default() });
            continue;
        }
        let Some(entry) = current.as_mut() else { continue };
        match word {
            "HEAD" => entry.head = rest.to_owned(),
            "branch" => entry.branch = Some(rest.strip_prefix("refs/heads/").unwrap_or(rest).to_owned()),
            "bare" => entry.bare = true,
            "locked" => entry.locked = Some(rest.to_owned()),
            "prunable" => entry.prunable = Some(rest.to_owned()),
            _ => {}
        }
    }
    rows
}

struct Repo {
    common_dir: PathBuf,
    primary_path: PathBuf,
    listed: Vec<Listed>,
    worktree_config: bool,
}
impl Repo {
    fn open(path: &Path) -> Result<Self> {
        let common = git(path, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?;
        let common_dir = normal(Path::new(common.trim()));
        let listed = parse_list(&git(path, &["worktree", "list", "--porcelain"])?);
        let primary_path = listed.first().map(|l| l.path.clone()).context("repository lists no worktree")?;
        let worktree_config = git_opt(path, &["config", "--bool", "--get", "extensions.worktreeConfig"]).as_deref() == Some("true");
        Ok(Self { common_dir, primary_path, listed, worktree_config })
    }
    /// Where repository-wide git commands run.
    fn dir(&self) -> &Path {
        if self.primary_path.is_dir() && !self.listed.first().is_some_and(|l| l.bare) { &self.primary_path } else { &self.common_dir }
    }
}

/// Directory of the repository `path` belongs to, also for a worktree whose
/// directory is gone (through the ledger).
fn repo_dir(hub: &Hub, path: &Path) -> Result<PathBuf> {
    if path.is_dir() {
        return Ok(path.to_path_buf());
    }
    let (_, ledger) = read_ledger(hub)?;
    row(&ledger, &key(path))
        .and_then(|row| row.primary_path.or(row.common_dir))
        .map(PathBuf::from)
        .filter(|dir| dir.is_dir())
        .with_context(|| format!("'{}' is not a known repository or worktree", path.display()))
}

/// Directories that may hold repositories: workspaces, sessions (live and
/// remembered) and repositories already in the ledger.
fn candidates(hub: &Hub, ledger: &Value) -> Vec<PathBuf> {
    let mut paths: Vec<String> = vec![];
    if let Ok(document) = hub.store.document("workspaces") {
        for row in document.pointer("/value/tables/workspaces").and_then(Value::as_object).into_iter().flat_map(|t| t.values()) {
            paths.extend(row["path"].as_str().map(str::to_owned));
        }
    }
    if let Ok(index) = hub.store.document("session-index") {
        for tab in index.pointer("/value/gui/tabs").and_then(Value::as_array).into_iter().flatten() {
            if tab["endpoint_id"].is_null() || tab["endpoint_id"]["kind"] == "local" {
                paths.extend(tab["cwd"].as_str().map(str::to_owned));
            }
        }
        for native in index.pointer("/value/native_sessions").and_then(Value::as_array).into_iter().flatten() {
            paths.extend(native["cwd"].as_str().map(str::to_owned));
        }
    }
    if let Some(ctx) = hub.ctx.upgrade() {
        paths.extend(ctx.sessions.lock().values().map(|s| s.cwd.to_string_lossy().into_owned()));
        for snapshot in ctx.runtimes.snapshots() {
            for field in ["execution_cwd", "cwd"] {
                paths.extend(snapshot["dto"][field].as_str().map(str::to_owned));
            }
        }
    }
    for table in ["repos", "worktrees"] {
        for row in ledger[table].as_object().into_iter().flat_map(|t| t.values()) {
            paths.extend(row["primary_path"].as_str().map(str::to_owned));
        }
    }
    let mut seen = HashSet::new();
    let mut tops = vec![];
    for path in paths {
        if path.is_empty() || !seen.insert(path.clone()) {
            continue;
        }
        let path = PathBuf::from(path);
        if !path.is_absolute() || !path.is_dir() {
            continue;
        }
        // The checkout a path is in, found without spawning git.
        let Some(top) = path.ancestors().find(|dir| dir.join(".git").exists()) else { continue };
        let top = normal(top);
        if !tops.contains(&top) {
            tops.push(top);
        }
        if tops.len() >= MAX_CANDIDATES {
            break;
        }
    }
    tops
}

/// Sessions running now: their messaging ids and working directories.
#[derive(Default)]
struct Live {
    ids: HashSet<String>,
    cwds: Vec<PathBuf>,
}
impl Live {
    fn collect(hub: &Hub) -> Self {
        let mut live = Self::default();
        if let Ok(sessions) = hub.store.sessions() {
            live.ids.extend(sessions.into_iter().filter(|s| s.online).map(|s| s.address.session_id));
        }
        let Some(ctx) = hub.ctx.upgrade() else { return live };
        for snapshot in ctx.runtimes.snapshots() {
            let dto = &snapshot["dto"];
            if dto["status"] == "exited" {
                continue;
            }
            if let Some(id) = snapshot["local_id"].as_u64() {
                live.ids.insert(format!("kode:runtime:gui:{id}"));
            }
            for field in ["runtime_session_id", "session_uuid", "native_thread_id"] {
                live.ids.extend(dto[field].as_str().filter(|v| !v.is_empty()).map(str::to_owned));
            }
            if let Some(cwd) = dto["execution_cwd"].as_str().or_else(|| dto["cwd"].as_str()).filter(|v| !v.is_empty()) {
                live.cwds.push(normal(Path::new(cwd)));
            }
        }
        for session in ctx.sessions.lock().values() {
            if matches!(session.state.status, kode_core::session::state::Status::Exited(_)) {
                continue;
            }
            if let Some(uuid) = &session.session_id {
                live.ids.insert(uuid.clone());
                live.ids.insert(format!("kode:{}:{uuid}", session.backend_key));
            }
            live.cwds.push(normal(&session.cwd));
        }
        live
    }
    fn online(&self, owner: Option<&str>, path: &Path) -> bool {
        owner.is_some_and(|id| self.ids.contains(id)) || self.cwds.iter().any(|cwd| cwd.starts_with(path))
    }
}

// ---- scan ------------------------------------------------------------------

#[derive(Clone, Debug, Default, Serialize)]
pub struct Primary {
    pub path: String,
    pub branch: Option<String>,
    pub head: String,
    pub dirty: bool,
    pub dirty_files: Vec<String>,
    pub ahead_upstream: u64,
    pub behind_upstream: u64,
    pub branch_drifted: bool,
    pub unsynced_merged_count: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct Worktree {
    pub path: String,
    pub common_dir: String,
    pub primary_path: String,
    pub is_primary: bool,
    pub is_kode_managed: bool,
    pub is_ephemeral_tmp: bool,
    pub branch: Option<String>,
    pub head: String,
    pub base_branch: Option<String>,
    pub base_commit: Option<String>,
    pub merge_policy: String,
    pub lifecycle: String,
    pub merge_evidence: Option<String>,
    pub primary_synced: bool,
    pub dirty: bool,
    pub dirty_count: usize,
    pub unpushed_count: u64,
    pub ahead_of_base: u64,
    pub behind_base: u64,
    pub locked: bool,
    pub lock_reason: Option<String>,
    pub prunable: bool,
    pub prunable_reason: Option<String>,
    pub owner_session_id: Option<String>,
    pub session_online: bool,
    pub task_id: Option<String>,
    pub purpose: Option<String>,
    pub mr: Option<Mr>,
    pub created_at: Option<u64>,
    pub updated_at: Option<u64>,
    pub cleanable: bool,
    pub orphan_attention: bool,
}

struct View {
    repo: Repo,
    default_branch: String,
    expected_branch: String,
    primary: Primary,
    /// Every dirty path of the primary checkout (`primary.dirty_files` is capped).
    primary_dirty: Vec<String>,
    worktrees: Vec<Worktree>,
}
impl View {
    fn json(&self) -> Value {
        let count = |test: &dyn Fn(&Worktree) -> bool| self.worktrees.iter().filter(|w| test(w)).count();
        json!({
            "common_dir": self.repo.common_dir,
            "primary_path": self.repo.primary_path,
            "default_branch": self.default_branch,
            "expected_branch": self.expected_branch,
            "primary": self.primary,
            "counts": {
                "total": self.worktrees.len(),
                "active": count(&|w| matches!(w.lifecycle.as_str(), "active" | "pushed" | "mr_open")),
                "prunable": count(&|w| w.prunable),
                "ephemeral_tmp": count(&|w| w.is_ephemeral_tmp),
                "merged_unsynced": count(&|w| matches!(w.lifecycle.as_str(), "merged" | "merged_pending_sync")),
                "cleanable": count(&|w| w.cleanable),
                "orphan_attention": count(&|w| w.orphan_attention),
            },
            "worktrees": self.worktrees,
        })
    }
    fn find(&self, path: &Path) -> Option<&Worktree> {
        let path = key(path);
        self.worktrees.iter().find(|w| w.path == path)
    }
    /// The ref the primary checkout follows for `base`: the remote branch
    /// when there is one, else the local branch.
    fn sync_target(&self, base: &str) -> Option<String> {
        let dir = self.repo.dir();
        [format!("refs/remotes/origin/{base}"), format!("refs/heads/{base}")].into_iter().find(|r| resolve(dir, r).is_some())
    }
    /// Why the primary checkout cannot fast-forward to `target` now.
    fn sync_blocker(&self, base: &str, target: &str) -> Option<(&'static str, Vec<String>)> {
        if self.primary.branch.as_deref() != Some(base) {
            return Some(("branch_drifted", vec![]));
        }
        let dir = self.repo.dir();
        if !is_ancestor(dir, &self.primary.head, target) {
            return Some(("not_fast_forward", vec![]));
        }
        let conflicts = dirty_conflicts(dir, &self.primary_dirty, target);
        (!conflicts.is_empty()).then_some(("dirty_conflict", conflicts))
    }
}

struct Env {
    root: PathBuf,
    temps: Vec<PathBuf>,
    live: Live,
}

struct RepoRefs {
    origin_head: Option<String>,
    oids: HashMap<String, String>,
    upstreams: HashMap<String, String>,
    trees: Mutex<HashMap<String, Option<String>>>,
    range_patches: Mutex<HashMap<(String, String), HashSet<String>>>,
}

impl RepoRefs {
    fn collect(dir: &Path) -> Self {
        let mut oids = HashMap::new();
        let mut upstreams = HashMap::new();
        let mut origin_head = None;
        if let Ok(text) = git(
            dir,
            &[
                "for-each-ref",
                "--format=%(refname)\t%(*objectname)\t%(objectname)\t%(upstream)\t%(symref)",
                "refs/heads",
                "refs/remotes",
            ],
        ) {
            for line in text.lines() {
                let mut cols = line.split('\t');
                let Some(refname) = cols.next().filter(|s| !s.is_empty()) else { continue };
                let peeled = cols.next().unwrap_or_default().trim();
                let obj = cols.next().unwrap_or_default().trim();
                let up = cols.next().unwrap_or_default().trim();
                let symref = cols.next().unwrap_or_default().trim();
                let oid = if !peeled.is_empty() { peeled } else { obj };
                if !oid.is_empty() {
                    oids.insert(refname.to_owned(), oid.to_owned());
                }
                if let Some(branch) = refname.strip_prefix("refs/heads/") {
                    if !up.is_empty() {
                        upstreams.insert(branch.to_owned(), up.to_owned());
                    }
                }
                if refname == "refs/remotes/origin/HEAD" {
                    if let Some(branch) = symref.strip_prefix("refs/remotes/origin/").filter(|b| !b.is_empty()) {
                        origin_head = Some(branch.to_owned());
                    }
                }
            }
        }
        Self {
            origin_head,
            oids,
            upstreams,
            trees: Mutex::new(HashMap::new()),
            range_patches: Mutex::new(HashMap::new()),
        }
    }

    fn resolve_oid(&self, dir: &Path, rev: &str) -> Option<String> {
        if let Some(oid) = self.oids.get(rev) {
            return Some(oid.clone());
        }
        resolve(dir, rev)
    }

    fn default_branch(&self, dir: &Path, current: Option<&str>) -> String {
        if let Some(branch) = &self.origin_head {
            return branch.clone();
        }
        if let Some(head) = git_opt(dir, &["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]) {
            if let Some(branch) = head.strip_prefix("refs/remotes/origin/") {
                return branch.to_owned();
            }
        }
        for branch in ["main", "master"] {
            let full = format!("refs/heads/{branch}");
            if self.oids.contains_key(&full) || resolve(dir, &full).is_some() {
                return branch.to_owned();
            }
        }
        current.unwrap_or("main").to_owned()
    }

    fn upstream_of(&self, branch: Option<&str>) -> Option<String> {
        self.upstreams.get(branch?).cloned()
    }

    fn tree_of(&self, dir: &Path, target: &str) -> Option<String> {
        let key = self.oids.get(target).cloned().unwrap_or_else(|| target.to_owned());
        if let Some(cached) = self.trees.lock().unwrap_or_else(|p| p.into_inner()).get(&key).cloned() {
            return cached;
        }
        let computed = git_opt(dir, &["rev-parse", &format!("{key}^{{tree}}")]);
        self.trees.lock().unwrap_or_else(|p| p.into_inner()).insert(key, computed.clone());
        computed
    }

    fn range_contains_patch(&self, dir: &Path, mb: &str, target: &str, patch_id: &str) -> bool {
        let target_oid = self.oids.get(target).cloned().unwrap_or_else(|| target.to_owned());
        let key = (mb.to_owned(), target_oid.clone());
        if let Some(cached) = self.range_patches.lock().unwrap_or_else(|p| p.into_inner()).get(&key) {
            return cached.contains(patch_id);
        }
        let range = format!("{mb}..{target_oid}");
        let set: HashSet<String> = match command(dir, &["log", "--no-merges", "--max-count=200", "-p", "--binary", &range]).output() {
            Ok(log_out) if log_out.status.success() && !log_out.stdout.is_empty() => patch_ids(dir, &log_out.stdout).into_iter().collect(),
            _ => HashSet::new(),
        };
        let found = set.contains(patch_id);
        self.range_patches.lock().unwrap_or_else(|p| p.into_inner()).insert(key, set);
        found
    }
}

fn default_branch(dir: &Path, current: Option<&str>) -> String {
    if let Some(head) = git_opt(dir, &["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]) {
        if let Some(branch) = head.strip_prefix("refs/remotes/origin/") {
            return branch.to_owned();
        }
    }
    for branch in ["main", "master"] {
        if resolve(dir, &format!("refs/heads/{branch}")).is_some() {
            return branch.to_owned();
        }
    }
    current.unwrap_or("main").to_owned()
}

fn prepare_view(repo: Repo, ledger: &Value) -> (View, RepoRefs) {
    let dir = repo.dir().to_path_buf();
    let refs = RepoRefs::collect(&dir);
    let common = key(&repo.common_dir);
    let first = repo.listed.first().cloned().unwrap_or_default();
    let default_branch = refs.default_branch(&dir, first.branch.as_deref());
    let expected_branch = ledger["repos"][&common]["expected_primary_branch"].as_str().filter(|b| !b.is_empty()).map(str::to_owned).unwrap_or_else(|| default_branch.clone());
    let primary_dirty = if first.bare || !repo.primary_path.is_dir() { vec![] } else { status_paths(&repo.primary_path).unwrap_or_default() };
    let (behind_upstream, ahead_upstream) = refs.upstream_of(first.branch.as_deref()).map(|up| divergence(&dir, &up, &first.head)).unwrap_or((0, 0));
    let primary = Primary {
        path: key(&repo.primary_path),
        branch: first.branch.clone(),
        head: first.head.clone(),
        dirty: !primary_dirty.is_empty(),
        dirty_files: primary_dirty.iter().take(MAX_DIRTY_FILES).cloned().collect(),
        ahead_upstream,
        behind_upstream,
        branch_drifted: first.branch.as_deref() != Some(expected_branch.as_str()),
        unsynced_merged_count: 0,
    };
    let worktrees = Vec::with_capacity(repo.listed.len());
    (View { repo, default_branch, expected_branch, primary, primary_dirty, worktrees }, refs)
}

fn describe(view: &View, refs: &RepoRefs, entry: &Listed, is_primary: bool, ledger: &Value, env: &Env) -> Worktree {
    let dir = view.repo.dir();
    let path = key(&entry.path);
    let ledger_row = row(ledger, &path).unwrap_or_default();
    let meta = read_config(&entry.path, view.repo.worktree_config).or(&ledger_row.meta);
    let prunable = entry.prunable.is_some() || !entry.path.is_dir();
    let dirty_count = if prunable || entry.bare {
        0
    } else if is_primary {
        view.primary_dirty.len()
    } else {
        status_paths(&entry.path).map(|p| p.len()).unwrap_or(0)
    };
    let dirty = dirty_count > 0;
    let lock_owner = entry.locked.as_deref().and_then(|r| r.strip_prefix("kode:")).map(str::to_owned);
    let owner = meta.owner_session_id.clone().or(lock_owner);
    let session_online = env.live.online(owner.as_deref(), &entry.path);
    let mr = meta.mr();
    let merge_policy = meta.merge_policy.clone().filter(|p| MERGE_POLICIES.contains(&p.as_str())).unwrap_or_else(|| "sync_primary".into());
    let base_branch = if is_primary { Some(view.expected_branch.clone()) } else { meta.base_branch.clone().or_else(|| Some(view.expected_branch.clone())) };
    let base = base_branch.clone().unwrap_or_default();
    let local_base_name = format!("refs/heads/{base}");
    let remote_base_name = format!("refs/remotes/origin/{base}");
    let local_base_oid = refs.resolve_oid(dir, &local_base_name);
    let remote_base_oid = refs.resolve_oid(dir, &remote_base_name);
    let local_base = local_base_oid.as_ref().map(|_| local_base_name);
    let remote_base = remote_base_oid.as_ref().map(|_| remote_base_name);
    let base_ref = local_base.clone().or_else(|| remote_base.clone());
    let base_ref_oid = local_base_oid.clone().or_else(|| remote_base_oid.clone());
    let head = entry.head.clone();
    let branch_upstream = refs.upstream_of(entry.branch.as_deref());
    let (behind_base, ahead_of_base) = match &base_ref {
        Some(base_ref) if !is_primary && !head.is_empty() => divergence(dir, base_ref, &head),
        _ => (0, 0),
    };

    let mut merge_evidence = None;
    let mut primary_synced = true;
    let mut unpushed_count;
    let lifecycle: &str;
    if is_primary {
        unpushed_count = view.primary.ahead_upstream;
        lifecycle = if dirty || unpushed_count > 0 { "active" } else { "clean" };
    } else {
        let start = meta.base_commit.clone().or(base_ref_oid);
        let unmodified = start.as_deref() == Some(head.as_str());
        unpushed_count = match (&branch_upstream, &base_ref) {
            (Some(up), _) => count(dir, &["rev-list", "--count", &format!("{up}..{head}")]),
            (None, Some(base_ref)) => count(dir, &["rev-list", "--count", &head, "--not", "--remotes", base_ref]),
            (None, None) => count(dir, &["rev-list", "--count", &head, "--not", "--remotes"]),
        };
        if unmodified {
            // No commit of its own: nothing to merge, only uncommitted edits.
            unpushed_count = 0;
            primary_synced = !dirty;
            lifecycle = if dirty { "active" } else { "clean" };
            if !dirty {
                merge_evidence = Some("unmodified");
            }
        } else {
            let base_commit = meta.base_commit.as_deref();
            let mut checked: HashMap<String, Option<&'static str>> = HashMap::new();
            let mut check_target = |target_ref: &str, target_oid: Option<&str>| -> Option<&'static str> {
                let cache_key = target_oid.filter(|s| !s.is_empty()).unwrap_or(target_ref);
                if let Some(&prev) = checked.get(cache_key) {
                    return prev;
                }
                let res = merged_into_cached(dir, &head, target_ref, base_commit, Some(refs));
                checked.insert(cache_key.to_owned(), res);
                res
            };
            merge_evidence = if mr.as_ref().is_some_and(|mr| mr.state.as_deref() == Some("merged")) {
                Some("mr")
            } else {
                remote_base
                    .as_deref()
                    .map(|r| (r, remote_base_oid.as_deref()))
                    .into_iter()
                    .chain(local_base.as_deref().map(|l| (l, local_base_oid.as_deref())))
                    .find_map(|(target, oid)| check_target(target, oid))
            };
            let primary_evidence = check_target(&view.primary.head, Some(view.primary.head.as_str()));
            primary_synced = primary_evidence.is_some();
            lifecycle = if merge_evidence.is_some() || primary_synced {
                // Its changes live on in the base; nothing is only here.
                unpushed_count = 0;
                if primary_synced {
                    "synced"
                } else if view.sync_target(&base).is_some_and(|target| view.sync_blocker(&base, &target).is_some()) {
                    "merged_pending_sync"
                } else {
                    "merged"
                }
            } else if mr.as_ref().is_some_and(|mr| matches!(mr.state.as_deref(), Some("opened" | "open" | "draft" | "locked"))) {
                "mr_open"
            } else if branch_upstream.is_some() && unpushed_count == 0 {
                "pushed"
            } else {
                "active"
            };
            merge_evidence = merge_evidence.or(primary_evidence);
        }
    }
    let settled = matches!(lifecycle, "synced" | "clean");
    let is_kode_managed = entry.path.starts_with(&env.root) || !meta.is_empty();
    Worktree {
        common_dir: key(&view.repo.common_dir),
        primary_path: key(&view.repo.primary_path),
        is_primary,
        is_kode_managed: !is_primary && is_kode_managed,
        is_ephemeral_tmp: is_ephemeral(&entry.path, &env.temps),
        branch: entry.branch.clone(),
        head,
        base_branch,
        base_commit: meta.base_commit.clone(),
        merge_policy: merge_policy.clone(),
        lifecycle: lifecycle.to_owned(),
        merge_evidence: merge_evidence.map(str::to_owned),
        primary_synced,
        dirty,
        dirty_count,
        unpushed_count,
        ahead_of_base,
        behind_base,
        locked: entry.locked.is_some(),
        lock_reason: entry.locked.clone().filter(|r| !r.is_empty()),
        prunable,
        prunable_reason: entry.prunable.clone().or_else(|| prunable.then(|| "directory is missing".to_owned())),
        owner_session_id: owner,
        session_online,
        task_id: meta.task_id.clone(),
        purpose: meta.purpose.clone(),
        mr,
        created_at: meta.created_at,
        updated_at: ledger_row.updated_at.or(meta.created_at),
        cleanable: !is_primary && !dirty && unpushed_count == 0 && !session_online && settled,
        orphan_attention: !is_primary && !session_online && merge_policy != "mr_only" && (dirty || !settled),
        path,
    }
}

/// Kode-managed worktrees get a ledger row; it records when their HEAD or
/// lifecycle last changed (the cleanup TTL counts from there). Rows of
/// worktrees their scanned repository no longer lists are dropped.
fn record_seen(hub: &Hub, views: &mut [View]) -> Result<()> {
    let at = now();
    let stamps = update_ledger(hub, |ledger| {
        let scanned: HashSet<String> = views.iter().map(|v| key(&v.repo.common_dir)).collect();
        let listed: HashSet<String> = views.iter().flat_map(|v| v.worktrees.iter().map(|w| w.path.clone())).collect();
        if let Some(rows) = ledger["worktrees"].as_object_mut() {
            rows.retain(|path, row| listed.contains(path) || !row["common_dir"].as_str().is_some_and(|c| scanned.contains(c)));
        }
        let mut stamps = HashMap::new();
        for view in views.iter() {
            for worktree in view.worktrees.iter().filter(|w| w.is_kode_managed && !w.prunable) {
                let mut current = row(ledger, &worktree.path).unwrap_or_default();
                let changed = current.last_head.as_deref() != Some(&worktree.head) || current.last_lifecycle.as_deref() != Some(&worktree.lifecycle) || current.common_dir.is_none();
                if changed {
                    current.common_dir = Some(worktree.common_dir.clone());
                    current.primary_path = Some(worktree.primary_path.clone());
                    current.branch = worktree.branch.clone();
                    current.last_head = Some(worktree.head.clone());
                    current.last_lifecycle = Some(worktree.lifecycle.clone());
                    current.updated_at = Some(at);
                    put_row(ledger, &worktree.path, &current);
                }
                stamps.insert(worktree.path.clone(), current.updated_at);
            }
        }
        stamps
    })?;
    for worktree in views.iter_mut().flat_map(|v| v.worktrees.iter_mut()) {
        if let Some(stamp) = stamps.get(&worktree.path) {
            worktree.updated_at = *stamp;
        }
    }
    Ok(())
}

fn views(hub: &Hub, only: Option<&Path>) -> Result<Vec<View>> {
    let settings = integrations::settings(hub)?;
    let env = Env { root: normal(&effective_root_dir(&settings)), temps: temp_roots(), live: Live::collect(hub) };
    let (_, ledger) = read_ledger(hub)?;
    let paths = match only {
        Some(path) => vec![repo_dir(hub, path)?],
        None => candidates(hub, &ledger),
    };
    let opened = parallel_map(paths, |_, path| Repo::open(&path));
    let mut repos: Vec<Repo> = vec![];
    for res in opened {
        match res {
            Ok(repo) if !repos.iter().any(|r| r.common_dir == repo.common_dir) => repos.push(repo),
            Ok(_) => {}
            Err(error) if only.is_some() => return Err(error),
            Err(_) => {}
        }
    }
    let prepared: Vec<(View, RepoRefs)> = parallel_map(repos, |_, repo| prepare_view(repo, &ledger));
    let tasks: Vec<(usize, usize)> = prepared
        .iter()
        .enumerate()
        .flat_map(|(ri, (view, _))| (0..view.repo.listed.len()).map(move |ei| (ri, ei)))
        .collect();
    let described = parallel_map(tasks, |_, (ri, ei)| {
        let (view, refs) = &prepared[ri];
        (ri, describe(view, refs, &view.repo.listed[ei], ei == 0, &ledger, &env))
    });
    let mut views: Vec<View> = prepared.into_iter().map(|(view, _)| view).collect();
    for (ri, worktree) in described {
        views[ri].worktrees.push(worktree);
    }
    for view in &mut views {
        view.primary.unsynced_merged_count = view.worktrees.iter().filter(|w| matches!(w.lifecycle.as_str(), "merged" | "merged_pending_sync")).count();
    }
    record_seen(hub, &mut views)?;
    Ok(views)
}

fn view_of(hub: &Hub, path: &Path) -> Result<View> {
    views(hub, Some(path))?.into_iter().next().context("repository not found")
}

fn settings_json(settings: &integrations::Settings) -> Value {
    json!({
        "worktree_root_dir": settings.worktree_root_dir,
        "worktree_auto_cleanup": settings.worktree_auto_cleanup,
        "worktree_cleanup_ttl_hours": settings.worktree_cleanup_ttl_hours,
        "worktree_auto_prune": settings.worktree_auto_prune,
    })
}

#[derive(Default, Deserialize)]
pub struct ScanQuery {
    pub repo: Option<String>,
    pub session_id: Option<String>,
}

/// `GET /api/v1/messaging/worktrees`.
pub fn scan(hub: &Hub, query: &ScanQuery) -> Result<Value> {
    let settings = integrations::settings(hub)?;
    let repo = query.repo.as_deref().map(str::trim).filter(|r| !r.is_empty()).map(PathBuf::from);
    if repo.as_ref().is_some_and(|r| !r.is_absolute()) {
        bail!("repo must be an absolute path");
    }
    let mut views = views(hub, repo.as_deref())?;
    if let Some(session) = query.session_id.as_deref().filter(|s| !s.is_empty()) {
        for view in &mut views {
            view.worktrees.retain(|w| w.owner_session_id.as_deref() == Some(session));
        }
        views.retain(|v| !v.worktrees.is_empty());
    }
    Ok(json!({
        "effective_root_dir": effective_root_dir(&settings),
        "settings": settings_json(&settings),
        "repositories": views.iter().map(View::json).collect::<Vec<_>>(),
    }))
}

// ---- create and policy -----------------------------------------------------

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateInput {
    pub repo_path: String,
    pub branch: Option<String>,
    pub base_ref: Option<String>,
    pub merge_policy: Option<String>,
    pub owner_session_id: Option<String>,
    pub task_id: Option<String>,
    pub purpose: Option<String>,
    pub request_id: Option<String>,
}

fn trimmed(value: &Option<String>) -> Option<String> {
    value.as_deref().map(str::trim).filter(|v| !v.is_empty()).map(str::to_owned)
}

fn check_policy(policy: &Option<String>) -> Result<Option<String>> {
    match trimmed(policy) {
        Some(policy) if !MERGE_POLICIES.contains(&policy.as_str()) => bail!("merge_policy must be sync_primary or mr_only"),
        policy => Ok(policy),
    }
}

fn created(view: &View, path: &Path) -> Result<Value> {
    let worktree = view.find(path).context("worktree is not listed by git")?;
    Ok(json!({
        "worktree": worktree,
        "path": worktree.path,
        "branch": worktree.branch,
        "base_branch": worktree.base_branch,
        "base_commit": worktree.base_commit,
        "repository": view.json(),
    }))
}

/// Lock `path` for session `owner` (`kode:<owner>`), replacing a Kode lock.
fn lock_for(dir: &Path, path: &Path, owner: &str) -> Result<()> {
    let path_text = path.to_string_lossy();
    let _ = run(dir, &["worktree", "unlock", &path_text]);
    git(dir, &["worktree", "lock", "--reason", &format!("kode:{owner}"), &path_text]).map(|_| ())
}

/// `POST /api/v1/messaging/worktrees/create`.
pub fn create(hub: &Hub, input: CreateInput) -> Result<Value> {
    let merge_policy = check_policy(&input.merge_policy)?.unwrap_or_else(|| "sync_primary".into());
    let request_id = trimmed(&input.request_id);
    let owner = trimmed(&input.owner_session_id);
    if request_id.as_deref().is_some_and(|id| !valid_id(id)) || owner.as_deref().is_some_and(|id| !valid_id(id)) {
        bail!("request_id and owner_session_id must be valid ids");
    }
    let repo_path = PathBuf::from(input.repo_path.trim());
    if !repo_path.is_absolute() || !repo_path.is_dir() {
        bail!("repo_path must be an existing absolute directory");
    }
    if let Some(id) = &request_id {
        let (_, ledger) = read_ledger(hub)?;
        if let Some(path) = ledger["requests"][id]["path"].as_str().map(PathBuf::from).filter(|p| p.is_dir()) {
            return created(&view_of(hub, &path)?, &path);
        }
    }
    let repo = Repo::open(&repo_path)?;
    let dir = repo.dir().to_path_buf();
    let primary_branch = repo.listed.first().and_then(|l| l.branch.clone());
    let fallback_branch = primary_branch.clone().unwrap_or_else(|| default_branch(&dir, None));
    let base_ref = trimmed(&input.base_ref).unwrap_or_else(|| fallback_branch.clone());
    let base_commit = resolve(&dir, &base_ref).with_context(|| format!("base_ref '{base_ref}' does not name a commit"))?;
    let base_name = base_ref.strip_prefix("refs/heads/").unwrap_or(&base_ref);
    let base_branch = if resolve(&dir, &format!("refs/heads/{base_name}")).is_some() {
        base_name.to_owned()
    } else if let Some(remote) = base_ref
        .strip_prefix("origin/")
        .or_else(|| {
            base_ref
                .strip_prefix("refs/remotes/")
                .and_then(|rest| rest.split_once('/').map(|(_, branch)| branch))
        })
        .filter(|b| !b.is_empty() && *b != "HEAD")
    {
        remote.to_owned()
    } else {
        fallback_branch
    };
    let branch = match trimmed(&input.branch) {
        Some(branch) => branch,
        None => {
            let topic = trimmed(&input.purpose).or_else(|| trimmed(&input.task_id)).unwrap_or_else(|| "worktree".into());
            let suffix = uuid::Uuid::new_v4().simple().to_string();
            format!("kode/{}-{}", slug(&topic.to_ascii_lowercase(), "worktree").chars().take(40).collect::<String>(), &suffix[..6])
        }
    };
    valid_branch(&dir, &branch)?;
    if repo.listed.iter().any(|l| l.branch.as_deref() == Some(branch.as_str())) {
        bail!("branch '{branch}' is already checked out in another worktree");
    }

    let settings = integrations::settings(hub)?;
    let parent = effective_root_dir(&settings).join(slug(&repo.primary_path.file_name().unwrap_or_default().to_string_lossy(), "repo"));
    std::fs::create_dir_all(&parent).with_context(|| format!("cannot create {}", parent.display()))?;
    // Real paths, so git, the ledger and later scans agree on the spelling.
    let parent = normal(&parent);
    let leaf = slug(&branch.replace('/', "-"), "worktree");
    let path = (1..1000).map(|n| if n == 1 { parent.join(&leaf) } else { parent.join(format!("{leaf}-{n}")) }).find(|p| !p.exists()).context("no free worktree directory")?;
    let path_text = path.to_string_lossy().into_owned();
    let existing = resolve(&dir, &format!("refs/heads/{branch}"));
    let base_commit = match &existing {
        Some(tip) => {
            git(&dir, &["worktree", "add", &path_text, &branch])?;
            git_opt(&dir, &["merge-base", tip, &base_commit]).unwrap_or(base_commit)
        }
        None => {
            git(&dir, &["worktree", "add", "-b", &branch, &path_text, &base_commit])?;
            base_commit
        }
    };
    let meta = Meta {
        base_branch: Some(base_branch),
        base_commit: Some(base_commit),
        owner_session_id: owner.clone(),
        task_id: trimmed(&input.task_id),
        purpose: trimmed(&input.purpose),
        merge_policy: Some(merge_policy),
        created_at: Some(now()),
        ..Default::default()
    };
    if let Err(error) = write_config(&path, &meta) {
        tracing::warn!(%error, "worktree config not written; the ledger still records it");
    }
    if let Some(owner) = &owner {
        lock_for(&dir, &path, owner)?;
    }
    let path_key = key(&path);
    let common = key(&repo.common_dir);
    let primary = key(&repo.primary_path);
    update_ledger(hub, |ledger| {
        let row = Row { meta: meta.clone(), common_dir: Some(common.clone()), primary_path: Some(primary.clone()), branch: Some(branch.clone()), updated_at: meta.created_at, ..Default::default() };
        put_row(ledger, &path_key, &row);
        ledger["repos"][&common]["primary_path"] = json!(primary);
        if let Some(id) = &request_id {
            ledger["requests"][id] = json!({"path": path_key, "at": now()});
            if let Some(requests) = ledger["requests"].as_object_mut().filter(|r| r.len() > MAX_REQUESTS) {
                let mut ages: Vec<(u64, String)> = requests.iter().map(|(k, v)| (v["at"].as_u64().unwrap_or(0), k.clone())).collect();
                ages.sort();
                for (_, id) in ages.into_iter().take(requests.len() - MAX_REQUESTS) {
                    requests.remove(&id);
                }
            }
        }
    })?;
    created(&view_of(hub, &path)?, &path)
}

/// Bind a worktree to the session working in it: config, ledger and lock.
pub fn bind_owner(hub: &Hub, path: &Path, session_id: &str) -> Result<()> {
    if !valid_id(session_id) {
        bail!("invalid session id");
    }
    let repo = Repo::open(path)?;
    let path_key = key(path);
    let (_, ledger) = read_ledger(hub)?;
    let mut current = row(&ledger, &path_key).unwrap_or_default();
    current.meta = read_config(path, repo.worktree_config).or(&current.meta);
    current.meta.owner_session_id = Some(session_id.to_owned());
    write_config(path, &current.meta)?;
    lock_for(repo.dir(), path, session_id)?;
    update_ledger(hub, |ledger| {
        let mut stored = row(ledger, &path_key).unwrap_or(current);
        stored.meta.owner_session_id = Some(session_id.to_owned());
        stored.common_dir = Some(key(&repo.common_dir));
        stored.primary_path = Some(key(&repo.primary_path));
        put_row(ledger, &path_key, &stored);
    })
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MrInput {
    pub iid: Option<Value>,
    pub url: String,
    pub state: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PolicyInput {
    pub worktree_path: Option<String>,
    pub repo_path: Option<String>,
    pub merge_policy: Option<String>,
    pub base_branch: Option<String>,
    pub expected_primary_branch: Option<String>,
    pub mr: Option<MrInput>,
}

/// `POST /api/v1/messaging/worktrees/policy`.
pub fn policy(hub: &Hub, input: PolicyInput) -> Result<Value> {
    let merge_policy = check_policy(&input.merge_policy)?;
    let worktree = trimmed(&input.worktree_path).map(PathBuf::from);
    let anchor = worktree.clone().or_else(|| trimmed(&input.repo_path).map(PathBuf::from)).context("worktree_path or repo_path is required")?;
    if !anchor.is_absolute() {
        bail!("paths must be absolute");
    }
    let view = view_of(hub, &anchor)?;
    let dir = view.repo.dir().to_path_buf();
    let common = key(&view.repo.common_dir);
    if let Some(path) = &worktree {
        let listed = view.find(path).context("worktree is not listed by git")?;
        if listed.is_primary {
            bail!("the primary checkout has no merge policy; use expected_primary_branch");
        }
        let path_key = listed.path.clone();
        let (_, ledger) = read_ledger(hub)?;
        let mut current = row(&ledger, &path_key).unwrap_or_default();
        current.meta = read_config(path, view.repo.worktree_config).or(&current.meta);
        if let Some(policy) = merge_policy {
            current.meta.merge_policy = Some(policy);
        }
        if let Some(base) = trimmed(&input.base_branch) {
            valid_branch(&dir, &base)?;
            current.meta.base_branch = Some(base);
        }
        if let Some(mr) = &input.mr {
            let url = mr.url.trim();
            if url.is_empty() || url.len() > 2048 || url.chars().any(char::is_control) {
                bail!("mr.url must be a nonempty URL of at most 2048 characters");
            }
            let iid = match &mr.iid {
                None | Some(Value::Null) => None,
                Some(Value::Number(n)) => Some(n.to_string()),
                Some(Value::String(s)) if !s.trim().is_empty() && s.len() <= 64 => Some(s.trim().to_owned()),
                Some(_) => bail!("mr.iid must be a number or short string"),
            };
            let state = match trimmed(&mr.state).map(|s| s.to_ascii_lowercase()) {
                Some(s) if s == "open" => Some("opened".to_owned()),
                Some(s) if matches!(s.as_str(), "opened" | "merged" | "closed" | "locked" | "draft") => Some(s),
                Some(s) => bail!("unknown mr.state '{s}'"),
                None => current.meta.mr_state.clone(),
            };
            current.meta.mr_iid = iid.or(current.meta.mr_iid.take());
            current.meta.mr_url = Some(url.to_owned());
            current.meta.mr_state = state;
        }
        if path.is_dir() {
            write_config(path, &current.meta)?;
        }
        current.common_dir = Some(common.clone());
        current.primary_path = Some(key(&view.repo.primary_path));
        current.updated_at = Some(now());
        update_ledger(hub, |ledger| put_row(ledger, &path_key, &current))?;
    } else if merge_policy.is_some() || input.base_branch.is_some() || input.mr.is_some() {
        bail!("merge_policy, base_branch and mr need worktree_path");
    }
    if let Some(expected) = input.expected_primary_branch.as_deref().map(str::trim) {
        if !expected.is_empty() {
            valid_branch(&dir, expected)?;
        }
        let primary = key(&view.repo.primary_path);
        update_ledger(hub, |ledger| {
            ledger["repos"][&common]["primary_path"] = json!(primary);
            ledger["repos"][&common]["expected_primary_branch"] = if expected.is_empty() { Value::Null } else { json!(expected) };
        })?;
    }
    let view = view_of(hub, &anchor)?;
    Ok(json!({
        "worktree": worktree.as_deref().and_then(|p| view.find(p)),
        "repository": view.json(),
    }))
}

// ---- sync primary ----------------------------------------------------------

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SyncInput {
    pub repo_path: String,
    pub source_ref: Option<String>,
}

/// `POST /api/v1/messaging/worktrees/sync-primary`: fast-forward the primary
/// checkout when that touches no dirty file; otherwise change nothing.
pub fn sync_primary(hub: &Hub, input: SyncInput) -> Result<Value> {
    let repo_path = PathBuf::from(input.repo_path.trim());
    if !repo_path.is_absolute() {
        bail!("repo_path must be an absolute path");
    }
    let first = view_of(hub, &repo_path)?;
    let dir = first.repo.dir().to_path_buf();
    if git_opt(&dir, &["remote"]).is_some_and(|remotes| remotes.lines().any(|r| r.trim() == "origin")) {
        // Offline or credential-less remotes just keep the refs we have.
        if let Err(error) = run_with_timeout(&dir, &["fetch", "--quiet", "--prune", "origin"], FETCH_TIMEOUT) {
            tracing::debug!(%error, "worktree sync fetch skipped");
        }
    }
    let view = view_of(hub, &repo_path)?;
    let base = view.expected_branch.clone();
    let target = match trimmed(&input.source_ref) {
        Some(source) => source,
        None => view.sync_target(&base).with_context(|| format!("base branch '{base}' does not exist"))?,
    };
    let target_commit = resolve(&dir, &target).with_context(|| format!("'{target}' does not name a commit"))?;
    let from = view.primary.head.clone();
    let refused = |reason: &str, conflicts: Vec<String>, view: &View| {
        json!({"synced": false, "reason": reason, "conflicting_dirty_files": conflicts, "primary": view.primary, "target": target, "from": from, "to": target_commit})
    };
    if is_ancestor(&dir, &target_commit, &from) {
        return Ok(json!({"synced": true, "reason": "up_to_date", "conflicting_dirty_files": [], "primary": view.primary, "target": target, "from": from, "to": from}));
    }
    if let Some((reason, conflicts)) = view.sync_blocker(&base, &target_commit) {
        return Ok(refused(reason, conflicts, &view));
    }
    let primary = view.repo.primary_path.clone();
    // Ordinary porcelain status omits ignored files. Have Git itself
    // refuse to overwrite them when checking out the fast-forward target.
    let merged = run(&primary, &["merge", "--ff-only", "--quiet", "--no-overwrite-ignore", &target_commit])?;
    let after = view_of(hub, &repo_path)?;
    if !merged.ok() {
        return Ok(refused(&format!("merge_failed: {}", merged.stderr), vec![], &after));
    }
    Ok(json!({"synced": true, "reason": "fast_forwarded", "conflicting_dirty_files": [], "primary": after.primary, "target": target, "from": from, "to": target_commit}))
}

// ---- cleanup ---------------------------------------------------------------

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CleanupInput {
    pub repo_path: Option<String>,
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub prune_only: bool,
    #[serde(default)]
    pub confirm_discard: bool,
    /// Settled worktrees go together with their ignored files.
    #[serde(default)]
    pub discard_ignored: bool,
}

/// `git worktree prune`; the paths it forgot. Git never prunes a locked
/// worktree, so a Kode lock on a deleted directory whose session is gone is
/// released first; other tools' locks are left alone.
fn prune(hub: &Hub, view: &View) -> Result<Vec<String>> {
    let repo = &view.repo;
    let dir = repo.dir();
    for worktree in view.worktrees.iter().filter(|w| w.prunable && !w.session_online && w.lock_reason.as_deref().is_some_and(|r| r.starts_with("kode:"))) {
        let _ = run(dir, &["worktree", "unlock", &worktree.path]);
    }
    git(dir, &["worktree", "prune"])?;
    let still: HashSet<PathBuf> = parse_list(&git(dir, &["worktree", "list", "--porcelain"])?).into_iter().map(|l| l.path).collect();
    let pruned: Vec<String> = repo.listed.iter().filter(|l| !still.contains(&l.path)).map(|l| key(&l.path)).collect();
    if !pruned.is_empty() {
        update_ledger(hub, |ledger| {
            if let Some(rows) = ledger["worktrees"].as_object_mut() {
                for path in &pruned {
                    rows.remove(path);
                }
            }
        })?;
    }
    Ok(pruned)
}

/// How much a removal may throw away beyond the committed work.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Force {
    /// What git's plain `worktree remove` accepts: no uncommitted or ignored file.
    None,
    /// Ignored files too; uncommitted and unpushed work still keeps the worktree.
    Ignored,
    /// Everything in it.
    All,
}

/// Remove one worktree. `Err(reason)` leaves it untouched.
fn remove(hub: &Hub, view: &View, worktree: &Worktree, force: Force) -> std::result::Result<Value, String> {
    if worktree.is_primary {
        return Err("primary".into());
    }
    if worktree.session_online {
        return Err("session_online".into());
    }
    if !worktree.cleanable && force != Force::All {
        return Err(if worktree.dirty { "dirty".into() } else if worktree.unpushed_count > 0 { "unpushed".into() } else { format!("not_merged:{}", worktree.lifecycle) });
    }
    // Git's own non-forced removal also ignores these paths. Check immediately
    // before the first mutation, including unlocking, and keep the worktree
    // if the check fails. Honor repo, per-worktree and global ignore rules.
    if force == Force::None {
        let ignored = git(
            Path::new(&worktree.path),
            &["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory", "-z"],
        )
        .map_err(|error| format!("ignored_files_check_failed: {error}"))?;
        if !ignored.is_empty() {
            return Err("ignored_files".into());
        }
    }
    let dir = view.repo.dir();
    if worktree.locked {
        let ours = worktree.lock_reason.as_deref().is_some_and(|r| r.starts_with("kode:"));
        if !ours && force != Force::All {
            return Err("locked".into());
        }
        let _ = run(dir, &["worktree", "unlock", &worktree.path]);
    }
    let mut args = vec!["worktree", "remove"];
    if force == Force::All && worktree.dirty {
        args.push("--force");
    }
    args.push(&worktree.path);
    let removed = run(dir, &args).map_err(|e| e.to_string())?;
    if !removed.ok() {
        return Err(format!("remove_failed: {}", removed.stderr));
    }
    // Only a branch whose work provably lives on in the base goes with it.
    let merged = matches!(worktree.lifecycle.as_str(), "merged" | "merged_pending_sync" | "synced" | "clean") && worktree.unpushed_count == 0;
    let branch_deleted = match worktree.branch.as_deref() {
        Some(branch) if merged && worktree.base_branch.as_deref() != Some(branch) && !view.worktrees.iter().any(|w| w.path != worktree.path && w.branch.as_deref() == Some(branch)) => git_ok(dir, &["branch", "-D", branch]),
        _ => false,
    };
    let _ = update_ledger(hub, |ledger| {
        if let Some(rows) = ledger["worktrees"].as_object_mut() {
            rows.remove(&worktree.path);
        }
    });
    Ok(json!({"path": worktree.path, "branch": worktree.branch, "branch_deleted": branch_deleted, "lifecycle": worktree.lifecycle}))
}

/// `POST /api/v1/messaging/worktrees/cleanup`.
pub fn cleanup(hub: &Hub, input: CleanupInput) -> Result<Value> {
    let single = trimmed(&input.worktree_path).map(PathBuf::from);
    let anchor = single.clone().or_else(|| trimmed(&input.repo_path).map(PathBuf::from));
    if anchor.as_ref().is_some_and(|p| !p.is_absolute()) {
        bail!("paths must be absolute");
    }
    if input.confirm_discard && single.is_none() {
        bail!("confirm_discard needs a single worktree_path");
    }
    let force = match (input.confirm_discard, input.discard_ignored) {
        (true, _) => Force::All,
        (false, true) => Force::Ignored,
        (false, false) => Force::None,
    };
    let targets = match &anchor {
        Some(path) => views(hub, Some(path))?,
        None => views(hub, None)?,
    };
    let mut pruned = vec![];
    for view in &targets {
        pruned.extend(prune(hub, view)?);
    }
    if input.prune_only {
        return Ok(json!({"pruned": pruned, "removed": [], "skipped": []}));
    }
    let mut removed = vec![];
    let mut skipped = vec![];
    for view in &targets {
        let view = view_of(hub, view.repo.dir())?;
        let chosen: Vec<&Worktree> = match &single {
            Some(path) => {
                let found = view.find(path);
                if found.is_none() && !pruned.contains(&key(path)) {
                    skipped.push(json!({"path": key(path), "reason": "not_found"}));
                }
                found.into_iter().collect()
            }
            None => view.worktrees.iter().filter(|w| w.cleanable).collect(),
        };
        for worktree in chosen {
            match remove(hub, &view, worktree, force) {
                Ok(done) => removed.push(done),
                Err(reason) => skipped.push(json!({"path": worktree.path, "reason": reason})),
            }
        }
    }
    Ok(json!({"pruned": pruned, "removed": removed, "skipped": skipped}))
}

/// One background pass: prune, then reclaim Kode-managed worktrees that are
/// cleanable and unchanged for the configured TTL.
pub fn maintain(hub: &Hub, at: u64) -> Result<Value> {
    let settings = integrations::settings(hub)?;
    if !settings.worktree_auto_prune && !settings.worktree_auto_cleanup {
        return Ok(json!({"pruned": [], "removed": []}));
    }
    let mut pruned = vec![];
    let mut removed = vec![];
    let ttl = settings.worktree_cleanup_ttl_hours.saturating_mul(3_600_000);
    for view in views(hub, None)? {
        let dir = view.repo.dir().to_path_buf();
        let mut changed = false;
        if settings.worktree_auto_prune && view.worktrees.iter().any(|w| w.prunable) {
            let forgot = prune(hub, &view)?;
            changed = !forgot.is_empty();
            pruned.extend(forgot);
        }
        if !settings.worktree_auto_cleanup {
            continue;
        }
        let view = if changed { view_of(hub, &dir)? } else { view };
        for worktree in view.worktrees.iter().filter(|w| w.cleanable && w.is_kode_managed && w.updated_at.is_some_and(|u| at.saturating_sub(u) >= ttl)) {
            match remove(hub, &view, worktree, Force::None) {
                Ok(done) => removed.push(done),
                Err(reason) => tracing::debug!(path = %worktree.path, %reason, "worktree kept"),
            }
        }
    }
    Ok(json!({"pruned": pruned, "removed": removed}))
}

// ---- reminders and session wiring -------------------------------------------

/// After a turn in a linked worktree whose work is not back in the primary
/// checkout: `(dedup key, notice)`, once per `(path, head, lifecycle)`.
pub(crate) fn idle_reminder(hub: &Hub, cwd: &Path) -> Option<(String, String)> {
    let root = linked_root(cwd)?;
    let view = view_of(hub, &root).ok()?;
    let worktree = view.find(&root)?;
    let pending = matches!(worktree.lifecycle.as_str(), "merged" | "merged_pending_sync");
    if worktree.is_primary || worktree.merge_policy == "mr_only" || matches!(worktree.lifecycle.as_str(), "clean" | "synced") || !(worktree.ahead_of_base > 0 || pending) {
        return None;
    }
    let reminder = format!("{}|{}|{}", worktree.path, worktree.head, worktree.lifecycle);
    let fresh = update_ledger(hub, |ledger| {
        let mut current = row(ledger, &worktree.path).unwrap_or_default();
        if current.last_reminded_key.as_deref() == Some(&reminder) {
            return false;
        }
        current.last_reminded_key = Some(reminder.clone());
        current.common_dir = Some(worktree.common_dir.clone());
        current.primary_path = Some(worktree.primary_path.clone());
        put_row(ledger, &worktree.path, &current);
        true
    })
    .ok()?;
    if !fresh {
        return None;
    }
    let base = worktree.base_branch.as_deref().unwrap_or("main");
    let branch = worktree.branch.as_deref().unwrap_or("(detached)");
    let state = match worktree.lifecycle.as_str() {
        "merged" => format!("这些改动已合入 `{base}`，但主目录 `{}` 还没同步。请把主目录快进到最新的 `{base}`，确认后清理这个 worktree。", worktree.primary_path),
        "merged_pending_sync" => format!("这些改动已合入 `{base}`，但主目录 `{}` 有冲突的未提交改动或不在 `{base}` 分支，暂时无法自动快进。请先处理主目录，再同步并清理这个 worktree。", worktree.primary_path),
        _ => format!("分支比 `{base}` 多 {} 个提交，还没合回。完成后请合回 `{base}`（或提交 MR），同步主目录 `{}`，再清理这个 worktree。", worktree.ahead_of_base, worktree.primary_path),
    };
    Some((reminder, format!("【Worktree 提醒】当前会话在 worktree `{}`（分支 `{branch}`）里工作。{state}", worktree.path)))
}

/// Register a session-created worktree as a child workspace of the
/// workspace holding its primary checkout (`session-index.worktreeParents`).
pub(crate) fn link_workspace_parent(hub: &Hub, primary: &Path, worktree: &Path) -> Result<Option<String>> {
    let document = hub.store.document("workspaces")?;
    let primary = normal(primary);
    let parent = document
        .pointer("/value/tables/workspaces")
        .and_then(Value::as_object)
        .and_then(|rows| rows.iter().find(|(_, row)| row["path"].as_str().is_some_and(|p| normal(Path::new(p)) == primary)))
        .map(|(id, _)| id.clone());
    let Some(parent) = parent else { return Ok(None) };
    let created = super::workspaces::local(hub, super::workspaces::Command::Create { path: worktree.to_string_lossy().into_owned(), title: None })?;
    let Some(child) = created["workspace_id"].as_str().map(str::to_owned) else { return Ok(None) };
    for _ in 0..3 {
        let index = hub.store.document("session-index")?;
        let mut value = index["value"].clone();
        if !value.is_object() {
            value = json!({"version": 1});
        }
        if !value["worktreeParents"].is_object() {
            value["worktreeParents"] = json!({});
        }
        value["worktreeParents"][&child] = json!(parent);
        if hub.store.save_document("session-index", index["revision"].as_u64().unwrap_or(0), value).is_ok() {
            return Ok(Some(child));
        }
    }
    bail!("session index kept changing; worktree parent not recorded")
}

#[cfg(test)]
#[path = "worktrees_tests.rs"]
mod tests;
