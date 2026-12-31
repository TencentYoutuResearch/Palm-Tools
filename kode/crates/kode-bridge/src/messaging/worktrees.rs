//! Git worktree lifecycle: every worktree of every repository Kode knows,
//! whether Kode, Maestro or a shell made it.
//!
//! Repositories come from workspace directories, session cwds and the
//! `worktree-ledger` document, deduplicated by `git rev-parse
//! --git-common-dir`. Whether a worktree's work already reached its base is
//! decided by verified GitHub PR evidence or immutable Git facts: ancestry,
//! `git cherry` patch ids, and finally `git merge-tree --write-tree`, whose
//! result equals the base tree when the base already holds every change (also
//! after the base moved on). Only a conflicting merge-tree falls back to one
//! combined patch-id: that walk skips binary payloads, ignores branches longer
//! than 200 commits, and runs one diff at a time. The same test against the
//! primary checkout's HEAD tells whether the user's main directory has the
//! change yet.
//!
//! Metadata is kept twice: in worktree-scoped git config (`kode.*`, so other
//! tools can read it) and in the ledger, which survives the directory being
//! deleted. Removing a worktree with local changes (including ignored files)
//! or unmerged work requires confirmation for that named worktree. Primary
//! fast-forward sync does not overwrite local changes or ignored files.
//!
//! Creation and deletion are both transactional: intent rows go to the ledger
//! before Git is touched, and a crash is recovered by the next `maintain`
//! pass. The immutable `kode.instanceId` ties a ledger row to one checkout, so
//! a reused directory never inherits the previous one's metadata. Deletion
//! renames the checkout aside to `.kode-trash-<uuid>` before pruning its Git
//! registration; only the recorded trash directory is ever deleted. See
//! `docs/arch/worktree-lifecycle.md` for the lifecycle contract.
use super::{integrations, model::{now, valid_id}, Hub};
mod cache;
mod github;
mod scan;
pub(super) use cache::Cache;
#[path = "worktrees/creation.rs"]
mod creation;
#[path = "worktrees/lineage.rs"]
mod lineage;
#[path = "worktrees/materialize.rs"]
mod materialize;
#[path = "worktrees/removal.rs"]
mod removal;
pub use creation::{create, CreateInput};
pub use lineage::{adopt, set, AdoptInput, SetInput};
use removal::Force;
pub use removal::RemovalState;
use crate::scan_cache::ScanCache;
use anyhow::{bail, Context, Result};
use kode_core::process::HideConsole;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

const LEDGER: &str = "worktree-ledger";
const MAX_DIRTY_FILES: usize = 50;
const MAX_CANDIDATES: usize = 512;
const MAX_REQUESTS: usize = 1000;
/// Automatic retries of a removal whose checkout was already moved aside.
const MAX_REMOVAL_RETRIES: u32 = 3;
const SCAN_CONCURRENCY: usize = 6;
const DEEP_CONCURRENCY: usize = 2;
const VIEW_TTL: Duration = Duration::from_secs(180);
/// Cap on in-process memo tables so a long-lived server does not grow without bound.
const MAX_MEMO_ENTRIES: usize = 16_384;
/// `git log -p` on the base and the branch-length cutoff for a combined
/// squash patch-id use the same bound. A longer branch's full diff dominates
/// a scan and almost never equals one commit on the base.
const SQUASH_PATCH_MAX_COMMITS: u64 = 200;
const FETCH_TIMEOUT: Duration = Duration::from_secs(30);
/// Background maintenance waits for startup traffic, then runs this often.
pub(super) const MAINTENANCE_DELAY: Duration = Duration::from_secs(120);
pub(super) const MAINTENANCE_INTERVAL: Duration = Duration::from_secs(15 * 60);
pub const MERGE_POLICIES: &[&str] = &["sync_primary", "mr_only"];
/// Ledger writes are read-modify-write; only this module writes the ledger.
static LEDGER_GATE: Mutex<()> = Mutex::new(());
/// Full squash diffs are large. Concurrent scan workers must not run them at once.
static SQUASH_DIFF_GATE: Mutex<()> = Mutex::new(());

use scan::ScanCaches;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct MergeCheckKey {
    repo: PathBuf,
    head_oid: String,
    target_oid: String,
    skip_ancestor: bool,
}

struct MergeMemo {
    /// Cached verdicts by `(common_dir, head_oid, target_oid, skip_ancestor)`.
    /// Only definitive results are stored; git command failures are never memoized.
    verdicts: Arc<ScanCache<MergeCheckKey, Option<&'static str>>>,
    /// Commit OID -> tree OID. Immutable for a commit object.
    trees: HashMap<String, String>,
}

fn merge_memo() -> &'static Mutex<MergeMemo> {
    static MEMO: OnceLock<Mutex<MergeMemo>> = OnceLock::new();
    MEMO.get_or_init(|| {
        Mutex::new(MergeMemo {
            verdicts: Arc::new(ScanCache::new(Duration::MAX, MAX_MEMO_ENTRIES)),
            trees: HashMap::new(),
        })
    })
}

struct SquashMemo {
    /// Patch-id of `git diff <merge-base> <head>`. `None` means "not worth trying".
    combined: HashMap<(String, String), Option<String>>,
    /// Patch-ids of non-merge commits in `<merge-base>..<target>`.
    ranges: HashMap<(String, String), HashSet<String>>,
}

fn squash_memo() -> &'static Mutex<SquashMemo> {
    static MEMO: OnceLock<Mutex<SquashMemo>> = OnceLock::new();
    MEMO.get_or_init(|| {
        Mutex::new(SquashMemo {
            combined: HashMap::new(),
            ranges: HashMap::new(),
        })
    })
}

#[cfg(test)]
static GIT_TRACE: std::sync::LazyLock<Mutex<HashMap<PathBuf, Vec<Vec<String>>>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

#[cfg(test)]
fn clear_scan_caches() {
    let mut merge = merge_memo().lock().unwrap_or_else(|p| p.into_inner());
    merge.verdicts = Arc::new(ScanCache::new(Duration::MAX, MAX_MEMO_ENTRIES));
    merge.trees.clear();
    let mut squash = squash_memo().lock().unwrap_or_else(|p| p.into_inner());
    squash.combined.clear();
    squash.ranges.clear();
}

fn parallel_map<T, R, F>(items: Vec<T>, worker: F) -> Vec<R>
where
    T: Send,
    R: Send,
    F: Fn(usize, T) -> R + Sync,
{
    let total = items.len();
    let worker = |i, item| {
        let _slot = scan::MAIN.acquire();
        worker(i, item)
    };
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
    #[cfg(test)]
    for (root, log) in GIT_TRACE.lock().unwrap_or_else(|p| p.into_inner()).iter_mut() {
        if dir.starts_with(root) {
            log.push(args.iter().map(|s| (*s).to_owned()).collect());
        }
    }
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

/// `(behind, ahead)` of `head` against `base`.
fn divergence(refs: &RepoRefs, dir: &Path, base: &str, head: &str) -> Result<(u64, u64)> {
    if base == head { return Ok((0, 0)); }
    let read = || -> Result<(u64, u64)> {
        let text = git(dir, &["rev-list", "--left-right", "--count", &format!("{base}...{head}")])?;
        let mut counts = text.split_whitespace();
        Ok((counts.next().context("missing behind count")?.parse()?, counts.next().context("missing ahead count")?.parse()?))
    };
    if is_oid(base) && is_oid(head) && refs.stable_graph {
        scan::DIVERGENCE.get_or_try_init((refs.common.clone(), base.to_owned(), head.to_owned()), read).map(|counts| *counts)
    } else {
        read()
    }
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

fn is_oid(rev: &str) -> bool {
    matches!(rev.len(), 40 | 64) && rev.bytes().all(|b| b.is_ascii_hexdigit())
}

fn resolve_commit_oid(dir: &Path, rev: &str, cache: Option<&RepoRefs>) -> Option<String> {
    if let Some(oid) = cache.and_then(|c| c.oids.get(rev)) {
        return Some(oid.clone());
    }
    if is_oid(rev) {
        return Some(rev.to_owned());
    }
    resolve(dir, rev)
}

fn commit_tree(dir: &Path, oid: &str, cache: Option<&RepoRefs>) -> Option<String> {
    if let Some(c) = cache {
        return c.tree_of(dir, oid);
    }
    if is_oid(oid) {
        if let Some(cached) = merge_memo().lock().unwrap_or_else(|p| p.into_inner()).trees.get(oid).cloned() {
            return Some(cached);
        }
    }
    let computed = git_opt(dir, &["rev-parse", &format!("{oid}^{{tree}}")])?;
    if is_oid(oid) {
        let mut memo = merge_memo().lock().unwrap_or_else(|p| p.into_inner());
        if memo.trees.len() >= MAX_MEMO_ENTRIES {
            memo.trees.clear();
        }
        memo.trees.insert(oid.to_owned(), computed.clone());
    }
    Some(computed)
}

fn patch_ids(dir: &Path, input: &[u8]) -> Option<Vec<String>> {
    if input.is_empty() {
        return Some(vec![]);
    }
    let mut child = command(dir, &["patch-id", "--stable"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    if let Some(mut stdin) = child.stdin.take() {
        use std::io::Write;
        let _ = stdin.write_all(input);
    }
    let out = child.wait_with_output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|line| line.split_whitespace().next().map(str::to_owned))
            .collect(),
    )
}

/// Patch-id of the combined `merge-base..head` diff. Text only: `--binary`
/// inlines videos and model files and saturates the machine, while `patch-id`
/// already ignores "Binary files differ". Results for a commit pair never
/// change, so they stay cached for the life of the process. Returns `Err(())`
/// when git fails so transient errors are never cached.
fn combined_patch_id(dir: &Path, mb: &str, head: &str) -> std::result::Result<Option<String>, ()> {
    let key = (mb.to_owned(), head.to_owned());
    if let Some(cached) = squash_memo().lock().unwrap_or_else(|p| p.into_inner()).combined.get(&key) {
        return Ok(cached.clone());
    }
    let count_out = run(dir, &["rev-list", "--count", &format!("{mb}..{head}")]).map_err(|_| ())?;
    if !count_out.ok() {
        return Err(());
    }
    let commits: u64 = count_out.stdout.trim().parse().map_err(|_| ())?;
    if commits == 0 || commits > SQUASH_PATCH_MAX_COMMITS {
        let mut memo = squash_memo().lock().unwrap_or_else(|p| p.into_inner());
        if memo.combined.len() >= MAX_MEMO_ENTRIES {
            memo.combined.clear();
        }
        memo.combined.insert(key, None);
        return Ok(None);
    }
    let _gate = SQUASH_DIFF_GATE.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(cached) = squash_memo().lock().unwrap_or_else(|p| p.into_inner()).combined.get(&key) {
        return Ok(cached.clone());
    }
    let computed = match command(dir, &["diff", mb, head]).output() {
        Ok(diff_out) if diff_out.status.success() => {
            if diff_out.stdout.is_empty() {
                None
            } else {
                patch_ids(dir, &diff_out.stdout).ok_or(())?.into_iter().next()
            }
        }
        _ => return Err(()),
    };
    let mut memo = squash_memo().lock().unwrap_or_else(|p| p.into_inner());
    if memo.combined.len() >= MAX_MEMO_ENTRIES {
        memo.combined.clear();
    }
    memo.combined.insert(key, computed.clone());
    Ok(computed)
}

/// Patch-ids of up to [`SQUASH_PATCH_MAX_COMMITS`] non-merge commits on
/// `merge-base..target`. Failed walks return `Err(())` and are not memoized.
fn range_patch_ids(dir: &Path, mb: &str, target_oid: &str) -> std::result::Result<HashSet<String>, ()> {
    let key = (mb.to_owned(), target_oid.to_owned());
    if let Some(cached) = squash_memo().lock().unwrap_or_else(|p| p.into_inner()).ranges.get(&key) {
        return Ok(cached.clone());
    }
    let _gate = SQUASH_DIFF_GATE.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(cached) = squash_memo().lock().unwrap_or_else(|p| p.into_inner()).ranges.get(&key) {
        return Ok(cached.clone());
    }
    let max = SQUASH_PATCH_MAX_COMMITS.to_string();
    let range = format!("{mb}..{target_oid}");
    let set: HashSet<String> = match command(dir, &["log", "--no-merges", "--max-count", &max, "-p", &range]).output() {
        Ok(log_out) if log_out.status.success() => {
            if log_out.stdout.is_empty() {
                HashSet::new()
            } else {
                patch_ids(dir, &log_out.stdout).ok_or(())?.into_iter().collect()
            }
        }
        _ => return Err(()),
    };
    let mut memo = squash_memo().lock().unwrap_or_else(|p| p.into_inner());
    if memo.ranges.len() >= MAX_MEMO_ENTRIES {
        memo.ranges.clear();
    }
    memo.ranges.insert(key, set.clone());
    Ok(set)
}

/// Combined squash patch-id fallback when later commits on `target` edited the
/// same files and `merge-tree` therefore hits a 3-way conflict. Returns
/// `Err(())` on git command failure so callers never cache transient errors.
fn squash_patch_merged(dir: &Path, head: &str, target: &str, cache: Option<&RepoRefs>) -> std::result::Result<bool, ()> {
    let mb = match run(dir, &["merge-base", target, head]) {
        Ok(out) if out.code == Some(0) => {
            let trimmed = out.stdout.trim();
            if trimmed.is_empty() {
                return Err(());
            }
            trimmed.to_owned()
        }
        Ok(out) if out.code == Some(1) => return Ok(false),
        _ => return Err(()),
    };
    if mb == head {
        return Ok(false);
    }
    let Some(combined_id) = combined_patch_id(dir, &mb, head)? else {
        return Ok(false);
    };
    if let Some(cache) = cache {
        return cache.range_contains_patch(dir, &mb, target, &combined_id);
    }
    let target_oid = resolve_commit_oid(dir, target, None).ok_or(())?;
    Ok(range_patch_ids(dir, &mb, &target_oid)?.contains(&combined_id))
}

/// Check `head` against `target` by ancestry, patch ids, then the tree a
/// three-way merge would produce (plus combined squash patch-id when later
/// base commits touched the same files). Definitive verdicts are cached in
/// process memory by `(head_oid, target_oid, skip_ancestor)`.
fn merged_into_cached(dir: &Path, head: &str, target: &str, base_commit: Option<&str>, cache: Option<&RepoRefs>) -> Option<&'static str> {
    if head.is_empty() || target.is_empty() {
        return None;
    }
    let skip_ancestor = base_commit == Some(head);
    let head_oid = resolve_commit_oid(dir, head, cache)?;
    let target_oid = resolve_commit_oid(dir, target, cache)?;
    let key = MergeCheckKey {
        repo: cache.map_or_else(|| dir.to_owned(), |refs| refs.common.clone()),
        head_oid,
        target_oid,
        skip_ancestor,
    };
    let compute = || {
        let _slot = scan::DEEP.acquire();
        merge_verdict(dir, &key.head_oid, &key.target_oid, skip_ancestor, cache)
    };
    if cache.is_some_and(|refs| !refs.stable_graph) {
        return compute().unwrap_or_else(|verdict| verdict);
    }
    let verdicts = merge_memo().lock().unwrap_or_else(|p| p.into_inner()).verdicts.clone();
    verdicts.get_or_try_init(key.clone(), compute).map(|v| *v).unwrap_or_else(|verdict| verdict)
}

// Err carries a best-effort answer for this caller only, never for the memo.
type Verdict = Option<&'static str>;
fn merge_verdict(dir: &Path, head_oid: &str, target_oid: &str, skip_ancestor: bool, cache: Option<&RepoRefs>) -> std::result::Result<Verdict, Verdict> {
    let mut cacheable = true;
    let store = |cacheable: bool, verdict| {
        if cacheable { Ok(verdict) } else { Err(verdict) }
    };
    if !skip_ancestor {
        match run(dir, &["merge-base", "--is-ancestor", head_oid, target_oid]) {
            Ok(out) if out.code == Some(0) => return store(cacheable, Some("ancestor")),
            Ok(out) if out.code == Some(1) => {}
            _ => cacheable = false,
        }
    }
    let mut cherry = false;
    match run(dir, &["cherry", target_oid, head_oid]) {
        Ok(out) if out.ok() => {
            let lines: Vec<&str> = out.stdout.lines().filter(|l| !l.trim().is_empty()).collect();
            if !lines.is_empty() && lines.iter().all(|l| l.starts_with("- ")) {
                cherry = true;
            }
        }
        _ => cacheable = false,
    }
    // Patch IDs ignore whitespace and can also match reverted patches.
    // A clean three-way merge that would add content must veto a cherry hit.
    let evidence = if cherry { "cherry" } else { "merge_tree" };
    let head_tree = commit_tree(dir, head_oid, cache);
    let target_tree = commit_tree(dir, target_oid, cache);
    match (&head_tree, &target_tree) {
        (Some(ht), Some(tt)) if ht == tt => return store(cacheable, Some(evidence)),
        (Some(_), Some(_)) => {}
        _ => cacheable = false,
    }
    match run(dir, &["merge-tree", "--write-tree", target_oid, head_oid]) {
        Ok(out) => {
            let tree = out.stdout.lines().next().map(str::trim).unwrap_or_default();
            if out.code == Some(0) && !tree.is_empty() && target_tree.as_deref() == Some(tree) {
                return store(cacheable, Some(evidence));
            }
            // A clean merge whose tree still differs has work that is not in
            // `target`. The combined patch-id walk is only for a 3-way conflict
            // (exit 1), where later edits touched the same files.
            if out.code == Some(0) {
                if tree.is_empty() || target_tree.is_none() {
                    cacheable = false;
                }
                return store(cacheable, None);
            }
            if out.code != Some(1) {
                return Err(None);
            }
        }
        Err(_) => return Err(None),
    }
    if cherry { return store(cacheable, Some("cherry")); }
    match squash_patch_merged(dir, head_oid, target_oid, cache) {
        Ok(true) => store(cacheable, Some("merge_tree")),
        Ok(false) => store(cacheable, None),
        Err(()) => Err(None),
    }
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

/// Canonical repository identity shared by the primary and linked checkouts.
pub(super) fn repository_common_dir(path: &Path) -> Result<PathBuf> {
    Repo::common_dir(path)
}

/// Public spelling of a worktree path for tool callers (same normalization
/// the ledger and `git worktree list` use).
pub fn normalize_worktree_key(path: &str) -> String {
    key(Path::new(path))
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

pub(crate) fn preview_worktree_roots(hub: &Hub) -> [PathBuf; 2] {
    let settings = integrations::settings(hub).unwrap_or_default();
    [effective_root_dir(&settings), effective_root_dir(&Default::default())]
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

/// A stale gitfile still identifies a checkout for display filtering.
pub(super) fn linked_marker(path: &Path) -> Option<&Path> {
    let root = path.ancestors().find(|dir| dir.join(".git").exists())?;
    root.join(".git").is_file().then_some(root)
}

/// Only a live linked checkout qualifies for registration and Git operations.
pub(crate) fn linked_root(path: &Path) -> Option<PathBuf> {
    let root = linked_marker(path)?;
    let gitdir = PathBuf::from(removal::gitdir(root)?);
    (gitdir.join("HEAD").is_file() && gitdir.join("commondir").is_file()).then(|| root.to_owned())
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
    /// Immutable identity of this checkout; a reused path gets a new one.
    instance_id: Option<String>,
    parent_path: Option<String>,
    parent_instance_id: Option<String>,
    source: Option<String>,
    comment: Option<String>,
    status: Option<String>,
    /// An existing local branch was reused: never delete it on cleanup.
    preserve_branch: Option<bool>,
}
impl Meta {
    fn pairs(&self) -> [(&'static str, Option<String>); 17] {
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
            ("instanceId", self.instance_id.clone()),
            ("parentPath", self.parent_path.clone()),
            ("parentInstanceId", self.parent_instance_id.clone()),
            ("source", self.source.clone()),
            ("comment", self.comment.clone()),
            ("status", self.status.clone()),
            ("preserveBranch", self.preserve_branch.map(|b| b.to_string())),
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
                "kode.instanceid" => meta.instance_id = value,
                "kode.parentpath" => meta.parent_path = value,
                "kode.parentinstanceid" => meta.parent_instance_id = value,
                "kode.source" => meta.source = value,
                "kode.comment" => meta.comment = value,
                "kode.status" => meta.status = value,
                "kode.preservebranch" => meta.preserve_branch = value.and_then(|v| v.parse().ok()),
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
            instance_id: self.instance_id.or_else(|| other.instance_id.clone()),
            parent_path: self.parent_path.or_else(|| other.parent_path.clone()),
            parent_instance_id: self.parent_instance_id.or_else(|| other.parent_instance_id.clone()),
            source: self.source.or_else(|| other.source.clone()),
            comment: self.comment.or_else(|| other.comment.clone()),
            status: self.status.or_else(|| other.status.clone()),
            preserve_branch: self.preserve_branch.or(other.preserve_branch),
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
    /// `creating` / `create_failed`: an unfinished creation (§4 of the design).
    state: Option<String>,
    failure: Option<String>,
    /// This creation made the branch, so rollback may delete it.
    branch_created: Option<bool>,
}

fn read_ledger(hub: &Hub) -> Result<(u64, Value)> {
    let document = hub.store.document(LEDGER)?;
    let revision = document["revision"].as_u64().unwrap_or(0);
    let mut value = document["value"].clone();
    if !value.is_object() {
        value = json!({"version": 1});
    }
    for table in ["worktrees", "repos", "requests", "removals"] {
        if !value[table].is_object() {
            value[table] = json!({});
        }
    }
    Ok((revision, value))
}

/// Inspect committed history against local refs without fetching or switching branches.
pub(super) fn main_drift(cwd: &Path) -> Option<String> {
    let root = linked_root(cwd)?;
    let base = ["refs/remotes/github/main", "refs/remotes/origin/main", "refs/heads/main"]
        .into_iter().find(|name| git(&root, &["rev-parse", "--verify", name]).is_ok())?;
    let behind = git(&root, &["rev-list", "--count", &format!("HEAD..{base}")]).ok()?.trim().parse::<u64>().ok()?;
    let state = if behind == 0 {
        "clean"
    } else {
        match run(&root, &["merge-tree", "--write-tree", "HEAD", base]).ok()?.code {
            Some(0) => "clean",
            Some(1) => "conflicts",
            _ => "unknown",
        }
    };
    Some(format!(" {base}: behind by {behind}, merge: {state}."))
}

/// A parked task may outlive its runtime. Resolve its managed checkout without a repository scan.
pub(super) fn task_checkout(hub: &Hub, task_id: &str) -> Option<PathBuf> {
    let (_, ledger) = read_ledger(hub).ok()?;
    ledger["worktrees"].as_object()?.iter().find_map(|(path, row)| {
        let path = Path::new(path);
        (row["task_id"].as_str() == Some(task_id) && path.is_absolute() && path.join(".git").is_file())
            .then(|| path.to_owned())
    })
}

/// Preview only current, Kode-managed linked checkouts of an authorized repository.
pub(crate) fn preview_linked_roots(hub: &Hub, allowed: &[PathBuf]) -> Vec<PathBuf> {
    let Ok((_, ledger)) = read_ledger(hub) else { return Vec::new() };
    let Some(rows) = ledger["worktrees"].as_object() else { return Vec::new() };
    let mut repositories = HashMap::new();
    rows.iter().filter_map(|(path, row)| {
        let path = Path::new(path);
        let primary = Path::new(row["primary_path"].as_str()?);
        let common = Path::new(row["common_dir"].as_str()?);
        let instance = row["instance_id"].as_str()?;
        if !primary.is_absolute() || !common.is_absolute() || !path.is_absolute()
            || !row["state"].is_null() || path == primary || !allowed.iter().any(|root| kode_core::pty::simplify_windows_path(root) == primary)
        {
            return None;
        }
        let repo = repositories.entry(primary).or_insert_with(|| Repo::open(primary).ok()).as_ref()?;
        if repo.common_dir != common || repo.primary_path != primary
            || !repo.listed.iter().any(|entry| entry.path == path && entry.prunable.is_none())
            || path.canonicalize().ok().is_none_or(|real| kode_core::pty::simplify_windows_path(&real) != path)
            || read_config(path, repo.worktree_config).instance_id.as_deref() != Some(instance)
        {
            return None;
        }
        Some(path.to_path_buf())
    }).collect()
}

fn update_ledger<T>(hub: &Hub, change: impl FnOnce(&mut Value) -> T) -> Result<T> {
    edit_ledger(hub, true, |ledger, _| change(ledger))
}

fn edit_ledger<T>(hub: &Hub, invalidate: bool, change: impl FnOnce(&mut Value, u64) -> T) -> Result<T> {
    let _gate = LEDGER_GATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let (revision, mut value) = read_ledger(hub)?;
    let before = value.clone();
    let result = change(&mut value, revision);
    if value != before {
        let saved = hub.store.save_document(LEDGER, revision, value)?;
        if invalidate {
            hub.worktree_cache.ledger_changed(&before, &saved["value"]);
        }
    }
    Ok(result)
}

fn row(ledger: &Value, path: &str) -> Option<Row> {
    serde_json::from_value(ledger["worktrees"].get(path)?.clone()).ok()
}

fn put_row(ledger: &mut Value, path: &str, row: &Row) {
    ledger["worktrees"][path] = serde_json::to_value(row).unwrap_or_default();
}

/// A ledger row only belongs to a checkout while `kode.instanceId` on disk
/// matches it. Old rows without an id are treated as legacy, not as reused.
fn matching_row(ledger: &Value, path: &Path, worktree_config: bool) -> Row {
    let stored = row(ledger, &key(path)).unwrap_or_default();
    if stored.meta.instance_id.is_some() && read_config(path, worktree_config).instance_id != stored.meta.instance_id {
        Row::default()
    } else {
        stored
    }
}

/// One-time `instance_id` migration and stale-row invalidation before a scan
/// merges ledger rows into `git worktree list` output.
fn reconcile_identities(ledger: &mut Value, configs: &mut HashMap<PathBuf, (bool, Meta)>) {
    for (path, (worktree_config, disk)) in configs {
        let path_key = path.to_string_lossy();
        let Some(mut stored) = row(ledger, &path_key) else { continue };
        // A prunable checkout has no config to compare; the ledger is the
        // only place its metadata survives until prune removes the row.
        if !path.is_dir() { continue; }
        if let Some(id) = stored.meta.instance_id.as_deref() {
            if disk.instance_id.as_deref() != Some(id) {
                // The path was reused: discard the old row (and its intent).
                if let Some(rows) = ledger["worktrees"].as_object_mut() { rows.remove(path_key.as_ref()); }
            }
            continue;
        }
        // Only Kode-managed rows get an id; external worktrees stay unmanaged.
        if stored.meta.is_empty() { continue; }
        let mut meta = disk.clone().or(&stored.meta);
        meta.instance_id = Some(uuid::Uuid::new_v4().to_string());
        if write_config_with_existing(path, &meta, worktree_config.then_some(&*disk)).is_ok() {
            *disk = meta.clone();
            stored.meta = meta;
            put_row(ledger, &path_key, &stored);
        }
    }
}

fn read_config(dir: &Path, enabled: bool) -> Meta {
    if !dir.is_dir() {
        return Meta::default();
    }
    // Without the extension `--worktree` can read the shared config. Only
    // consult the linked checkout's own file in that case.
    let scope = if enabled {
        "--worktree".to_owned()
    } else {
        let Some(file) = removal::gitdir(dir).map(|d| PathBuf::from(d).join("config.worktree")).filter(|f| f.is_file()) else {
            return Meta::default();
        };
        format!("--file={}", file.display())
    };
    Meta::from_config(&git(dir, &["config", &scope, "--get-regexp", r"^kode\."]).unwrap_or_default())
}

fn write_config(dir: &Path, meta: &Meta) -> Result<()> {
    write_config_with_existing(dir, meta, None)
}

fn write_config_with_existing(dir: &Path, meta: &Meta, existing: Option<&Meta>) -> Result<()> {
    // Enabling the extension makes a shared core.worktree apply to *every*
    // linked checkout. Keep it disabled in such stores and access the same
    // per-checkout metadata file directly, without migrating user config.
    let direct = git_ok(dir, &["config", "--local", "--get", "core.worktree"]) && !has_worktree_config(dir);
    let scope = if direct {
        let gitdir = removal::gitdir(dir).context("shared core.worktree requires a linked checkout for Kode metadata")?;
        format!("--file={}", Path::new(&gitdir).join("config.worktree").display())
    } else {
        git(dir, &["config", "extensions.worktreeConfig", "true"])?;
        "--worktree".to_owned()
    };
    // `--unset-all` is only worth a Git process when the key is actually set;
    // scans and creations otherwise spawn one process per unset field.
    let before = existing.map(Meta::pairs).unwrap_or_else(|| read_config(dir, !direct).pairs());
    for ((name, value), (_, before)) in meta.pairs().into_iter().zip(before) {
        if value.is_none() && before.is_none() {
            continue;
        }
        let name = format!("kode.{name}");
        match value {
            Some(value) if Some(&value) != before.as_ref() => {
                git(dir, &["config", &scope, &name, &value])?;
            }
            Some(_) => {}
            None => {
                let _ = run(dir, &["config", &scope, "--unset-all", &name]);
            }
        }
    }
    Ok(())
}

// ---- repositories ----------------------------------------------------------

#[derive(Clone, Debug, Default)]
struct Listed {
    path: PathBuf,
    status: OnceLock<scan::Status>,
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

/// Commands that must survive moving the last usable linked checkout aside.
/// Override the stale worktree only for this process, never for checkout I/O.
fn store_git(common: &Path, args: &[&str]) -> Result<String> {
    let mut command = vec!["--git-dir=.", "--work-tree=."];
    command.extend_from_slice(args);
    git(common, &command).map_err(|error| anyhow::anyhow!("{} in '{}': {error}", args.join(" "), common.display()))
}

#[derive(Clone)]
struct Repo {
    github: Option<Arc<github::Github>>,
    common_dir: PathBuf,
    status_config: Option<u64>,
    primary_path: PathBuf,
    command_dir: PathBuf,
    primary_error: Option<String>,
    listed: Vec<Listed>,
    worktree_config: bool,
}
impl Repo {
    fn open(path: &Path) -> Result<Self> {
        let (common_dir, dir) = Self::identify(path)?;
        Self::open_known(&dir, common_dir)
    }
    fn common_dir(path: &Path) -> Result<PathBuf> {
        let common = git(path, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?;
        Ok(normal(Path::new(common.trim())))
    }
    fn identify(path: &Path) -> Result<(PathBuf, PathBuf)> {
        let error = match Self::common_dir(path) {
            Ok(common) => return Ok((common, path.to_owned())),
            Err(error) => error,
        };
        // The UI and the ledger use primary_path. Even if Git cannot
        // start there, the store can still name its linked checkouts.
        let dot_git = path.join(".git");
        let common = normal(if dot_git.is_dir() { &dot_git } else { path });
        if !common.join("worktrees").is_dir() {
            return Err(error);
        }
        let list = store_git(&common, &["worktree", "list", "--porcelain"])
            .map_err(|fallback| anyhow::anyhow!("{error}; fallback failed: {fallback}"))?;
        // A stale registration can point at a checkout of another repository.
        for entry in parse_list(&list).into_iter().skip(1) {
            if entry.path.join(".git").is_file() && Self::common_dir(&entry.path).is_ok_and(|dir| dir == common) {
                return Ok((common, entry.path));
            }
        }
        Err(error)
    }
    fn open_known(path: &Path, common_dir: PathBuf) -> Result<Self> {
        let listed = parse_list(&git(path, &["worktree", "list", "--porcelain"])?);
        let primary_path = listed.first().map(|l| l.path.clone()).context("repository lists no worktree")?;
        // Prefer a stable primary for cache sharing and removals, but a
        // directory existing does not mean Git can start in it.
        let primary_error = if primary_path == path {
            None
        } else {
            match Self::common_dir(&primary_path) {
                Ok(dir) if dir == common_dir => None,
                Ok(_) => Some("primary path belongs to a different repository".to_owned()),
                Err(error) => Some(error.to_string()),
            }
        };
        let command_dir = if primary_error.is_some() { path.to_owned() } else { primary_path.clone() };
        let (worktree_config, status_config, github) = scan::repo_config(path, &listed);
        Ok(Self { github, common_dir, primary_path, command_dir, primary_error, listed, worktree_config, status_config })
    }
    /// Where repository-wide git commands run.
    fn dir(&self) -> &Path {
        &self.command_dir
    }
}

fn has_worktree_config(dir: &Path) -> bool {
    git_opt(dir, &["config", "--bool", "--get", "extensions.worktreeConfig"]).as_deref() == Some("true")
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
        for (_, dto) in ctx.runtimes.published_rows().iter() {
            for field in ["execution_cwd", "cwd"] {
                paths.extend(dto[field].as_str().map(str::to_owned));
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
        let Some(top) = path.ancestors().find(|dir| dir.join(".git").exists()
            || (dir.join("HEAD").is_file() && dir.join("objects").is_dir() && dir.join("worktrees").is_dir())) else { continue };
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

/// Locks identify owners. Only current checkout use prevents removal.
#[derive(Default)]
struct Live {
    unknown_cwd: HashSet<String>,
    cwds: Vec<PathBuf>,
}
impl Live {
    fn collect(hub: &Hub) -> Self {
        let mut live = Self::default();
        let Some(ctx) = hub.ctx.upgrade() else { return live };
        let lifecycle = hub.store.document(super::session_lifecycle::DOCUMENT).unwrap_or_default();
        let workspaces = hub.store.document("workspaces").unwrap_or_default();
        let archived = super::session_lifecycle::archive_projection(&workspaces["value"], &lifecycle["value"]);
        let mut online = HashMap::new();
        for (id, dto) in ctx.runtimes.published_rows().iter() {
            if dto["status"] == "exited"
                || dto["runtime"].as_str().is_some_and(|runtime|
                    !*online.entry(runtime.to_owned()).or_insert_with(|| ctx.runtimes.available(runtime)))
                || archived.contains(&format!("kode:runtime:gui:{id}"))
                || ["runtime_session_id", "session_uuid", "native_thread_id"].iter()
                    .any(|f| dto[*f].as_str().is_some_and(|v| archived.contains(v))) {
                continue;
            }
            let cwd = dto["cwd"].as_str().filter(|v| !v.is_empty());
            let execution = dto["execution_cwd"].as_str().filter(|v| !v.is_empty());
            // A newly published runtime can precede its first cwd report.
            // Protect its owner until it reports a location or exits.
            if cwd.is_none() && execution.is_none() {
                live.unknown_cwd.insert(format!("kode:runtime:gui:{id}"));
                for field in ["runtime_session_id", "session_uuid", "native_thread_id"] {
                    live.unknown_cwd.extend(dto[field].as_str().filter(|v| !v.is_empty()).map(str::to_owned));
                }
            }
            // A settled cold DSH row (`cold_stamp`) has no live agent: its
            // published cwd is only the resumable workspace association, often
            // the linked checkout a child session was created in. Counting it
            // as current checkout use kept merged, clean Kode-managed worktrees
            // `session_online` forever. Busy turns, parked idle agents (no
            // stamp), GUI/native PTYs and unknown-cwd owners stay protected.
            let cold = dto["runtime"] == "dsh" && dto["status"] == "idle" && dto["cold_stamp"].is_string();
            if !cold {
                live.cwds.extend(cwd.map(|v| normal(Path::new(v))));
                if dto["status"] != "idle" || cwd.is_none() {
                    live.cwds.extend(execution.map(|v| normal(Path::new(v))));
                }
            }
        }
        for session in ctx.sessions.lock().values() {
            if !matches!(session.state.status, kode_core::session::state::Status::Exited(_)) {
                live.cwds.push(normal(&session.cwd));
            }
        }
        live
    }
    fn online(&self, owner: Option<&str>, path: &Path) -> bool {
        owner.is_some_and(|id| self.unknown_cwd.contains(id)) || self.cwds.iter().any(|cwd| cwd.starts_with(path))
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
    pub merge_evidence: Option<Value>,
    pub primary_synced: bool,
    pub dirty: bool,
    pub dirty_count: usize,
    #[serde(default)]
    pub dirty_files: Vec<String>,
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
    pub instance_id: Option<String>,
    pub parent_path: Option<String>,
    pub parent_instance_id: Option<String>,
    pub children: Vec<String>,
    pub source: Option<String>,
    pub comment: Option<String>,
    pub status: Option<String>,
    pub preserve_branch: bool,
    pub removal: Option<RemovalState>,
    pub creation_state: Option<String>,
}

#[derive(Clone)]
struct View {
    repo: Repo,
    default_branch: String,
    expected_branch: String,
    primary: Primary,
    /// Every dirty path of the primary checkout (`primary.dirty_files` is capped).
    primary_dirty: Arc<Vec<String>>,
    worktrees: Vec<Worktree>,
}
impl View {
    fn json(&self) -> Value {
        let count = |test: &dyn Fn(&Worktree) -> bool| self.worktrees.iter().filter(|w| test(w)).count();
        let mut value = json!({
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
        });
        if let Some(error) = &self.repo.primary_error {
            value["primary_error"] = json!(error);
        }
        value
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
    fn sync_blocker(&self, base: &str, target: &str, refs: Option<&RepoRefs>) -> Option<(&'static str, Vec<String>)> {
        if self.repo.primary_error.is_some() {
            return Some(("primary_unavailable", vec![]));
        }
        if self.primary.branch.as_deref() != Some(base) {
            return Some(("branch_drifted", vec![]));
        }
        let dir = self.repo.dir();
        let can_advance = if let Some(refs) = refs {
            // No commits unique to the primary means it is an ancestor.
            divergence(refs, dir, target, &self.primary.head).is_ok_and(|(_, ahead)| ahead == 0)
        } else {
            is_ancestor(dir, &self.primary.head, target)
        };
        if !can_advance {
            return Some(("not_fast_forward", vec![]));
        }
        let conflicts = dirty_conflicts(dir, &self.primary_dirty, target);
        (!conflicts.is_empty()).then_some(("dirty_conflict", conflicts))
    }
}

struct Env {
    temps: Vec<PathBuf>,
    live: Live,
}

struct RepoRefs {
    common: PathBuf,
    stable_graph: bool,
    complete: bool,
    remotes: Vec<String>,
    /// Default branch advertised by a remote HEAD; `origin` wins over other names.
    remote_head: Option<String>,
    oids: HashMap<String, String>,
    upstreams: HashMap<String, String>,
    trees: Mutex<HashMap<String, Option<String>>>,
    range_patches: Mutex<HashMap<(String, String), HashSet<String>>>,
}

impl RepoRefs {
    fn collect(repo: &Repo) -> Self {
        let dir = repo.dir();
        let mut complete = false;
        let mut replacements = false;
        let mut oids = HashMap::new();
        let mut upstreams = HashMap::new();
        let mut remote_head = None;
        if let Ok(text) = git(
            dir,
            &[
                "for-each-ref",
                "--format=%(refname)\t%(*objectname)\t%(objectname)\t%(upstream)\t%(symref)",
                "refs/heads",
                "refs/remotes",
                "refs/replace",
            ],
        ) {
            complete = true;
            for line in text.lines() {
                let mut cols = line.split('\t');
                let Some(refname) = cols.next().filter(|s| !s.is_empty()) else { continue };
                if refname.starts_with("refs/replace/") {
                    replacements = true;
                    continue;
                }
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
                if let Some(remote) = refname.strip_prefix("refs/remotes/").and_then(|r| r.strip_suffix("/HEAD")) {
                    if let Some(branch) = symref.strip_prefix(&format!("refs/remotes/{remote}/")).filter(|b| !b.is_empty()) {
                        if remote == "origin" || remote_head.is_none() {
                            remote_head = Some(branch.to_owned());
                        }
                    }
                }
            }
        }
        let stable_graph = complete && !replacements && !repo.common_dir.join("shallow").exists()
            && !repo.common_dir.join("info/grafts").exists();
        let mut remotes: Vec<_> = oids.iter().filter(|(name, _)| name.starts_with("refs/remotes/")).map(|(_, oid)| oid.clone()).collect();
        remotes.sort_unstable();
        remotes.dedup();
        Self {
            common: repo.common_dir.clone(),
            stable_graph,
            complete,
            remotes,
            remote_head,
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
        // A successful enumeration is authoritative for absent branches too.
        if self.complete { None } else { resolve(dir, rev) }
    }

    fn default_branch(&self, dir: &Path, current: Option<&str>) -> String {
        if let Some(branch) = &self.remote_head {
            return branch.clone();
        }
        if !self.complete {
            return default_branch(dir, current);
        }
        for branch in ["main", "master"] {
            let full = format!("refs/heads/{branch}");
            if self.oids.contains_key(&full) {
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
        if self.stable_graph && is_oid(&key) {
            if let Some(cached) = merge_memo().lock().unwrap_or_else(|p| p.into_inner()).trees.get(&key).cloned() {
                return Some(cached);
            }
        }
        let computed = git_opt(dir, &["rev-parse", &format!("{key}^{{tree}}")]);
        if let Some(tree) = &computed {
            self.trees.lock().unwrap_or_else(|p| p.into_inner()).insert(key.clone(), Some(tree.clone()));
            if self.stable_graph && is_oid(&key) {
                let mut memo = merge_memo().lock().unwrap_or_else(|p| p.into_inner());
                if memo.trees.len() >= MAX_MEMO_ENTRIES {
                    memo.trees.clear();
                }
                memo.trees.insert(key, tree.clone());
            }
        }
        computed
    }

    fn range_contains_patch(&self, dir: &Path, mb: &str, target: &str, patch_id: &str) -> std::result::Result<bool, ()> {
        let target_oid = self.oids.get(target).cloned().unwrap_or_else(|| target.to_owned());
        let key = (mb.to_owned(), target_oid.clone());
        if let Some(cached) = self.range_patches.lock().unwrap_or_else(|p| p.into_inner()).get(&key) {
            return Ok(cached.contains(patch_id));
        }
        let set = range_patch_ids(dir, mb, &target_oid)?;
        let found = set.contains(patch_id);
        self.range_patches.lock().unwrap_or_else(|p| p.into_inner()).insert(key, set);
        Ok(found)
    }
}

/// The default branch a remote's HEAD symref points at. `origin` is the
/// conventional name; repositories that only track `github` (or any other
/// name) fall back to the first remote that advertises a HEAD.
fn remote_head_branch(dir: &Path) -> Option<String> {
    let heads = git_opt(dir, &["for-each-ref", "--format=%(refname)%00%(symref)", "refs/remotes/*/HEAD"])?;
    let mut fallback = None;
    for line in heads.lines() {
        let Some((refname, symref)) = line.split_once('\0') else { continue };
        let Some(remote) = refname.strip_prefix("refs/remotes/").and_then(|r| r.strip_suffix("/HEAD")) else { continue };
        let Some(branch) = symref.strip_prefix(&format!("refs/remotes/{remote}/")).filter(|b| !b.is_empty()) else { continue };
        if remote == "origin" {
            return Some(branch.to_owned());
        }
        fallback.get_or_insert_with(|| branch.to_owned());
    }
    fallback
}

/// Remote refreshed before a sync: `origin` when configured, otherwise the
/// first remote, so a repository that only tracks `github` still fast-forwards.
fn default_remote(dir: &Path) -> Option<String> {
    let remotes = git_opt(dir, &["remote"])?;
    let remotes: Vec<&str> = remotes.lines().map(str::trim).filter(|r| !r.is_empty()).collect();
    remotes.iter().copied().find(|r| *r == "origin").or_else(|| remotes.first().copied()).map(str::to_owned)
}

fn default_branch(dir: &Path, current: Option<&str>) -> String {
    if let Some(branch) = remote_head_branch(dir) {
        return branch;
    }
    for branch in ["main", "master"] {
        if resolve(dir, &format!("refs/heads/{branch}")).is_some() {
            return branch.to_owned();
        }
    }
    current.unwrap_or("main").to_owned()
}

fn prepare_view(repo: Repo, ledger: &Value, cache: Option<&ScanCaches>) -> (View, RepoRefs) {
    let dir = repo.dir().to_path_buf();
    let refs = RepoRefs::collect(&repo);
    let common = key(&repo.common_dir);
    let first = &repo.listed[0];
    let default_branch = refs.default_branch(&dir, first.branch.as_deref());
    let expected_branch = ledger["repos"][&common]["expected_primary_branch"].as_str().filter(|b| !b.is_empty()).map(str::to_owned).unwrap_or_else(|| default_branch.clone());
    let primary_dirty = if first.bare || repo.primary_error.is_some() { Arc::default() } else { scan::status(cache, &repo, first) };
    let (behind_upstream, ahead_upstream) = refs.upstream_of(first.branch.as_deref())
        .and_then(|up| divergence(&refs, &dir, refs.oids.get(&up).unwrap_or(&up), &first.head).ok()).unwrap_or_default();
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

struct ScanEnv<'a> {
    env: Env,
    ledger: &'a Value,
    configs: &'a HashMap<PathBuf, (bool, Meta)>,
    cache: Option<&'a ScanCaches>,
}

// A ref-only update advances HEAD without updating the index. Unrelated
// staged edits do not prevent cleanup. Fail closed on either diff error.
fn index_matches_child(path: &Path, target: &str, start: &str, head: &str) -> bool {
    let Ok(staged) = git(path, &["diff", "--cached", "--no-renames", "--name-only", "-z", target, "--"]) else { return false };
    if staged.is_empty() {
        return true;
    }
    let Ok(changed) = git(path, &["diff", "--no-renames", "--name-only", "-z", start, head, "--"]) else { return false };
    let paths: HashSet<_> = staged.split_terminator('\0').collect();
    !changed.split_terminator('\0').any(|file| paths.contains(file))
}

fn describe(view: &View, refs: &RepoRefs, entry: &Listed, is_primary: bool, scan: &ScanEnv<'_>) -> Worktree {
    let dir = view.repo.dir();
    // parse_list already normalized these paths, including missing checkouts.
    let path = entry.path.to_string_lossy().into_owned();
    let ScanEnv { env, ledger, configs, cache } = scan;
    let cache = *cache;
    let ledger_row = row(ledger, &path).unwrap_or_default();
    let meta = configs[&entry.path].1.clone().or(&ledger_row.meta);
    let removal = removal::state_for(ledger, &path);
    let prunable = entry.prunable.is_some() || !entry.path.is_dir();
    let files = if prunable || entry.bare {
        Arc::default()
    } else if is_primary {
        view.primary_dirty.clone()
    } else {
        scan::status(cache, &view.repo, entry)
    };
    let dirty_count = files.len();
    let dirty = dirty_count > 0;
    let lock_owner = entry.locked.as_deref().and_then(|r| r.strip_prefix("kode:")).map(str::to_owned);
    let owner = meta.owner_session_id.clone().or(lock_owner);
    let session_online = env.live.online(owner.as_deref(), &entry.path);
    let mr = meta.mr();
    let merge_policy = meta.merge_policy.clone().filter(|p| MERGE_POLICIES.contains(&p.as_str())).unwrap_or_else(|| "sync_primary".into());
    let base_branch = if is_primary { Some(view.expected_branch.clone()) } else { meta.base_branch.clone().or_else(|| Some(view.expected_branch.clone())) };
    let base = base_branch.clone().unwrap_or_default();
    let local_base_name = format!("refs/heads/{base}");
    let tracking = refs.upstream_of(Some(&base));
    let remote_base_name = tracking.filter(|name| name.starts_with("refs/remotes/") && name.ends_with(&format!("/{base}")))
        .unwrap_or_else(|| format!("refs/remotes/{}/{base}", view.repo.github.as_ref().map_or("origin", |gh| &gh.remote)));
    let local_base_oid = refs.resolve_oid(dir, &local_base_name);
    let remote_base_oid = refs.resolve_oid(dir, &remote_base_name);
    let local_base = local_base_oid.as_ref().map(|_| local_base_name);
    let remote_base = remote_base_oid.as_ref().map(|_| remote_base_name);
    let base_ref = local_base.clone().or_else(|| remote_base.clone());
    let base_ref_oid = local_base_oid.clone().or_else(|| remote_base_oid.clone());
    let head = entry.head.clone();
    let branch_upstream = refs.upstream_of(entry.branch.as_deref());
    let (behind_base, ahead_of_base) = match &base_ref {
        Some(base_ref) if !is_primary && !head.is_empty() => divergence(refs, dir, base_ref_oid.as_deref().unwrap_or(base_ref), &head).unwrap_or_default(),
        _ => (0, 0),
    };

    let mut merge_evidence = None;
    let mut proof = None;
    let mut primary_synced = true;
    let unpushed_count;
    let lifecycle: &str;
    if is_primary {
        unpushed_count = view.primary.ahead_upstream;
        lifecycle = if dirty || unpushed_count > 0 { "active" } else { "clean" };
    } else if meta.base_commit.as_deref() == Some(head.as_str()) {
        unpushed_count = 0;
        primary_synced = !dirty;
        lifecycle = if dirty { "active" } else { "clean" };
        merge_evidence = (!dirty).then_some("unmodified");
    } else if let Some(gh) = &view.repo.github {
        let main = &view.expected_branch;
        let remote = format!("refs/remotes/{}/{main}", gh.remote);
        let target = refs.oids.get(&remote).or_else(|| refs.oids.get(&format!("refs/heads/{main}")));
        proof = target.and_then(|oid| {
            if is_ancestor(dir, &head, oid) {
                Some(json!({"source":"git_ancestor","base_ref":main,"head_ref_oid":head,
                    "merge_commit":head,"pr_number":null}))
            } else {
                gh.evidence(dir, &head, main, oid, scan, refs, &view.repo.listed).or_else(|| {
                    // Only the remote default branch can prove a rewritten integration.
                    let remote_oid = refs.oids.get(&remote)?;
                    let source = merged_into_cached(dir, &head, remote_oid, meta.base_commit.as_deref(), Some(refs))?;
                    Some(json!({"source":source,"base_ref":main,"head_ref_oid":head,
                        "merge_commit":remote_oid,"pr_number":null}))
                })
            }
        });
        primary_synced = proof.as_ref().and_then(|p| p["merge_commit"].as_str()).is_some_and(|commit|
            is_ancestor(dir, commit, &view.primary.head)
            && !(view.primary.dirty && meta.base_commit.as_deref().is_some_and(|start|
                !index_matches_child(&view.repo.primary_path, &view.primary.head, start, &head))));
        if proof.is_some() {
            unpushed_count = 0;
            lifecycle = if primary_synced {
                "synced"
            } else { "merged_pending_sync" };
        } else {
            unpushed_count = refs.unpushed(&view.repo, &head, branch_upstream.as_deref(), target.map(String::as_str));
            lifecycle = if unpushed_count == 0 { "pushed" } else { "active" };
        }
    } else {
        let start = meta.base_commit.as_deref().or(base_ref_oid.as_deref());
        let unmodified = start == Some(head.as_str());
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
                let res = merged_into_cached(dir, &head, cache_key, base_commit, Some(refs));
                checked.insert(cache_key.to_owned(), res);
                res
            };
            // MR state alone may refer to an older head.
            merge_evidence = remote_base.as_deref().and_then(|r| check_target(r, remote_base_oid.as_deref()))
                .or_else(|| local_base.as_deref().and_then(|l| check_target(l, local_base_oid.as_deref())));
            let primary_evidence = check_target(&view.primary.head, Some(view.primary.head.as_str()));
            let stale_index = view.primary.branch.as_deref() == Some(base.as_str())
                && view.primary.dirty && primary_evidence == Some("ancestor")
                && base_commit.is_some_and(|start| !index_matches_child(&view.repo.primary_path, &view.primary.head, start, &head));
            primary_synced = primary_evidence.is_some() && !stale_index;
            lifecycle = if merge_evidence.is_some() || primary_evidence.is_some() {
                // Its changes live on in the base; nothing is only here.
                unpushed_count = 0;
                // A separate integration branch is itself the sync destination.
                // Remote/MR evidence alone cannot certify a local checkout.
                let integrated = !primary_synced && view.primary.branch.as_deref().is_some_and(|b| b != base)
                    && meta.base_branch.is_some() && view.repo.primary_error.is_none()
                    && local_base_oid.as_deref().or(remote_base_oid.as_deref()).is_some_and(|oid| {
                        check_target(&base, Some(oid)) == Some("ancestor")
                            && view.repo.listed.iter().filter(|w| w.branch.as_deref() == Some(base.as_str()))
                                .all(|w| w.head == oid && base_commit.is_some_and(|start| index_matches_child(&w.path, oid, start, &head)))
                    });
                if stale_index {
                    "merged_pending_sync"
                } else if primary_synced || integrated {
                    "synced"
                } else if remote_base_oid.as_ref().or(local_base_oid.as_ref()).is_some_and(|target| view.sync_blocker(&base, target, Some(refs)).is_some()) {
                    "merged_pending_sync"
                } else {
                    "merged"
                }
            } else {
                // Only unresolved work needs the potentially expensive history walk.
                unpushed_count = refs.unpushed(&view.repo, &head, branch_upstream.as_deref(), base_ref_oid.as_deref());
                if mr.as_ref().is_some_and(|mr| matches!(mr.state.as_deref(), Some("opened" | "open" | "draft" | "locked"))) {
                    "mr_open"
                } else if branch_upstream.is_some() && unpushed_count == 0 {
                    "pushed"
                } else {
                    "active"
                }
            };
            merge_evidence = merge_evidence.or(primary_evidence);
        }
    }
    let settled = matches!(lifecycle, "synced" | "clean" | "merged" | "merged_pending_sync")
        && (!matches!(lifecycle, "merged" | "merged_pending_sync") || proof.is_some() || remote_base_oid.as_deref()
            .is_some_and(|oid| merged_into_cached(dir, &head, oid, meta.base_commit.as_deref(), Some(refs)).is_some()));
    // Identity, not location, decides management: a foreign checkout inside
    // the managed root stays unmanaged until `adopt` gives it an instance_id.
    let is_kode_managed = !meta.is_empty();
    Worktree {
        common_dir: view.repo.common_dir.to_string_lossy().into_owned(),
        primary_path: view.primary.path.clone(),
        is_primary,
        is_kode_managed: !is_primary && is_kode_managed,
        is_ephemeral_tmp: is_ephemeral(&entry.path, &env.temps),
        branch: entry.branch.clone(),
        head,
        base_branch,
        base_commit: meta.base_commit.clone(),
        merge_policy: merge_policy.clone(),
        lifecycle: lifecycle.to_owned(),
        merge_evidence: proof.or_else(|| merge_evidence.map(|source| json!({
            "source": if source == "ancestor" { "git_ancestor" } else { source },
            "base_ref":base,"head_ref_oid":entry.head,"pr_number":null,
            "merge_commit": (source == "ancestor").then_some(&entry.head)
        }))),
        primary_synced,
        dirty,
        dirty_count,
        dirty_files: files.iter().take(12).map(|p| p.chars().take(240).collect()).collect(),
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
        orphan_attention: !is_primary && !session_online && merge_policy != "mr_only" && (dirty || !matches!(lifecycle, "clean" | "synced")),
        instance_id: meta.instance_id,
        parent_path: meta.parent_path,
        parent_instance_id: meta.parent_instance_id,
        children: vec![],
        source: meta.source,
        comment: meta.comment,
        status: meta.status,
        preserve_branch: meta.preserve_branch.unwrap_or(false),
        removal,
        creation_state: ledger_row.state.filter(|s| s == "create_failed"),
        path,
    }
}

/// Kode-managed worktrees get a ledger row; it records when their HEAD or
/// lifecycle last changed (the cleanup TTL counts from there). Rows of
/// worktrees their scanned repository no longer lists are dropped.
fn record_seen(hub: &Hub, views: &mut [View]) -> Result<()> {
    let at = now();
    let stamps = edit_ledger(hub, false, |ledger, _| {
        let scanned: HashSet<String> = views.iter().map(|v| key(&v.repo.common_dir)).collect();
        let listed: HashSet<String> = views.iter().flat_map(|v| v.worktrees.iter().map(|w| w.path.clone())).collect();
        if let Some(rows) = ledger["worktrees"].as_object_mut() {
            // Unfinished creations are intent rows, not scanned checkouts.
            rows.retain(|path, row| listed.contains(path) || row["state"].is_string() || !row["common_dir"].as_str().is_some_and(|c| scanned.contains(c)));
        }
        let mut stamps = HashMap::new();
        for view in views.iter() {
            for worktree in view.worktrees.iter().filter(|w| w.is_kode_managed && !w.prunable) {
                let mut current = row(ledger, &worktree.path).unwrap_or_default();
                let changed = current.last_head.as_deref() != Some(&worktree.head) || current.last_lifecycle.as_deref() != Some(&worktree.lifecycle) || current.common_dir.is_none();
                if changed && (current.meta.instance_id.is_none() || current.meta.instance_id == worktree.instance_id) {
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

/// Explicit requests must surface the Git failure. A global pass records it
/// instead, keeping `path` and `reason` for existing worktree skip consumers.
fn repo_step<T>(result: Result<T>, path: &Path, reason: &str, strict: bool, skipped: &mut Vec<Value>) -> Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if strict => bail!("repository '{}': {error:#}", path.display()),
        Err(error) => {
            tracing::debug!(repo_path = %path.display(), reason, %error, "worktree repository skipped");
            skipped.push(json!({"path": path, "repo_path": path, "reason": reason, "error": format!("{error:#}")}));
            Ok(None)
        }
    }
}

fn read_views(hub: &Hub, only: Option<&Path>, cache: Option<&ScanCaches>) -> Result<Vec<View>> {
    read_views_reporting(hub, only, cache, &mut vec![])
}

fn read_views_reporting(hub: &Hub, only: Option<&Path>, cache: Option<&ScanCaches>, skipped: &mut Vec<Value>) -> Result<Vec<View>> {
    scan_repositories(hub, only, cache, skipped, None, |_, _| {})
}

fn scan_repositories(
    hub: &Hub, only: Option<&Path>, cache: Option<&ScanCaches>, skipped: &mut Vec<Value>,
    checkout: Option<&Path>, select: impl FnOnce(&mut Vec<PathBuf>, &Live),
) -> Result<Vec<View>> {
    let started = Instant::now();
    let env = Env { temps: temp_roots(), live: Live::collect(hub) };
    let (revision, ledger) = read_ledger(hub)?;
    let mut paths = match only {
        Some(path) => vec![repo_dir(hub, path)?],
        None => candidates(hub, &ledger),
    };
    select(&mut paths, &env.live);
    if paths.is_empty() {
        return Ok(vec![]);
    }
    let candidate_count = paths.len();
    let mut repos = scan::discover(paths, only.is_some(), skipped)?;
    if let Some(checkout) = checkout {
        // A turn-end reminder needs just its checkout and the primary.
        for repo in &mut repos {
            repo.listed.retain(|entry| entry.path == repo.primary_path || entry.path == checkout);
        }
    }
    let discovery_ms = started.elapsed().as_millis() as u64;
    let prepared: Vec<(View, RepoRefs)> = parallel_map(repos, |_, repo| prepare_view(repo, &ledger, cache));
    let tasks: Vec<(usize, usize)> = prepared
        .iter()
        .enumerate()
        .flat_map(|(ri, (view, _))| (0..view.repo.listed.len()).map(move |ei| (ri, ei)))
        .collect();
    let worktree_count = tasks.len();
    let read_configs = |recheck: bool| {
        parallel_map(prepared.iter().collect(), |_, (view, _)| {
            let repo = &view.repo;
            let enabled = if recheck { has_worktree_config(repo.dir()) } else { repo.worktree_config };
            scan::configs(repo, enabled)
        }).into_iter().flatten().collect()
    };
    let mut configs = read_configs(false);
    let (ledger, configs) = edit_ledger(hub, false, |ledger, current| {
        // A concurrent mutation may have replaced a checkout's identity after
        // discovery. Recheck before reconciling that newer ledger revision.
        if current != revision {
            configs = read_configs(true);
        }
        reconcile_identities(ledger, &mut configs);
        (ledger.clone(), configs)
    })?;
    parallel_map(prepared.iter().collect(), |_, (view, refs)| {
        refs.batch_trees(view, &configs, &ledger);
    });
    let scan = ScanEnv { env, ledger: &ledger, configs: &configs, cache };
    let preparation_ms = started.elapsed().as_millis() as u64 - discovery_ms;
    let described = parallel_map(tasks, |_, (ri, ei)| {
        let (view, refs) = &prepared[ri];
        let entry = &view.repo.listed[ei];
        (ri, describe(view, refs, entry, ei == 0, &scan))
    });
    let mut views: Vec<View> = prepared.into_iter().map(|(view, _)| view).collect();
    for (ri, worktree) in described {
        views[ri].worktrees.push(worktree);
    }
    for view in &mut views {
        view.primary.unsynced_merged_count = view.worktrees.iter().filter(|w| matches!(w.lifecycle.as_str(), "merged" | "merged_pending_sync")).count();
    }
    lineage::compute_children(&mut views);
    // record_seen prunes missing ledger entries. A partial reminder scan
    // cannot say anything about siblings it deliberately did not visit.
    if checkout.is_none() {
        record_seen(hub, &mut views)?;
    }
    let total_ms = started.elapsed().as_millis() as u64;
    if total_ms >= 1000 {
        tracing::debug!(candidate_count, repositories = views.len(), worktree_count, discovery_ms, preparation_ms, total_ms, "worktree ledger scan timing");
    }
    Ok(views)
}

fn views(hub: &Hub, repo: Option<&Path>) -> Result<Vec<Arc<View>>> {
    hub.worktree_cache.read(hub, repo, false, None)
}

/// Recheck live Git state before PA delegates a cleanup. Never trust a partner's
/// assertion that a checkout is merged or that its owner has gone away.
pub(super) fn pa_cleanup_ready(hub: &Hub, path: &Path) -> bool {
    if !path.is_absolute() { return false; }
    view_of(hub, path).is_ok_and(|view| view.worktrees.iter().any(|w|
        Path::new(&w.path) == path && w.cleanable && !w.is_primary && !w.session_online
        && !w.dirty && !w.locked && w.unpushed_count == 0 && w.merge_evidence.is_some()))
}

fn view_of(hub: &Hub, path: &Path) -> Result<View> {
    read_views(hub, Some(path), None)?.into_iter().next().context("repository not found")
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
    scan_with(hub, query, views)
}

pub(super) fn scan_http(hub: &Arc<Hub>, query: &ScanQuery, force: bool) -> Result<Value> {
    scan_with(hub, query, |_, repo| hub.worktree_cache.read(hub, repo, force, Some(hub)))
}

pub(super) fn scan_fresh(hub: &Hub, query: &ScanQuery) -> Result<Value> {
    scan_with(hub, query, |hub, repo| Ok(read_views(hub, repo, None)?.into_iter().map(Arc::new).collect()))
}

fn scan_with(hub: &Hub, query: &ScanQuery, read: impl FnOnce(&Hub, Option<&Path>) -> Result<Vec<Arc<View>>>) -> Result<Value> {
    let settings = integrations::settings(hub)?;
    let repo = query.repo.as_deref().map(str::trim).filter(|r| !r.is_empty()).map(PathBuf::from);
    if repo.as_ref().is_some_and(|r| !r.is_absolute()) {
        bail!("repo must be an absolute path");
    }
    let mut views = read(hub, repo.as_deref())?;
    // Runtime transitions do not mutate Git or the ledger. A warm view can
    // still say busy after an idle worker has returned to its primary cwd.
    // Revalidate changed repositories before granting cleanup eligibility.
    let live = Live::collect(hub);
    for view in &mut views {
        if view.worktrees.iter().any(|w| !w.is_primary && w.session_online != live.online(w.owner_session_id.as_deref(), Path::new(&w.path))) {
            hub.worktree_cache.invalidate(&view.repo.primary_path);
            *view = Arc::new(view_of(hub, view.repo.dir())?);
        }
    }
    let session = query.session_id.as_deref().filter(|s| !s.is_empty());
    let repositories: Vec<_> = views.iter().filter_map(|view| {
        if let Some(session) = session {
            let mut view = view.as_ref().clone();
            view.worktrees.retain(|w| w.owner_session_id.as_deref() == Some(session));
            (!view.worktrees.is_empty()).then(|| view.json())
        } else {
            Some(view.json())
        }
    }).collect();
    let mut result = json!({
        "effective_root_dir": effective_root_dir(&settings),
        "settings": settings_json(&settings),
    });
    result["repositories"] = Value::Array(repositories);
    Ok(result)
}

// ---- session binding -------------------------------------------------------

fn trimmed(value: &Option<String>) -> Option<String> {
    value.as_deref().map(str::trim).filter(|v| !v.is_empty()).map(str::to_owned)
}

/// Lock `path` for session `owner` (`kode:<owner>`), replacing a Kode lock.
fn lock_for(dir: &Path, path: &Path, owner: &str) -> Result<()> {
    let path_text = path.to_string_lossy();
    let _ = run(dir, &["worktree", "unlock", &path_text]);
    git(dir, &["worktree", "lock", "--reason", &format!("kode:{owner}"), &path_text]).map(|_| ())
}

/// Bind a worktree to the session working in it: config, ledger and lock.
pub fn bind_owner(hub: &Hub, path: &Path, session_id: &str) -> Result<()> {
    if !valid_id(session_id) {
        bail!("invalid session id");
    }
    let repo = Repo::open(path)?;
    let path_key = key(path);
    let (_, ledger) = read_ledger(hub)?;
    let mut current = matching_row(&ledger, path, repo.worktree_config);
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
    let merge_policy = creation::check_policy(&input.merge_policy)?;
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
        let mut current = matching_row(&ledger, path, view.repo.worktree_config);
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
    if let Some(error) = &first.repo.primary_error {
        bail!("cannot sync primary '{}': {error}", first.repo.primary_path.display());
    }
    let dir = first.repo.dir().to_path_buf();
    if let Some(remote) = default_remote(&dir) {
        // Offline or credential-less remotes just keep the refs we have.
        if let Err(error) = run_with_timeout(&dir, &["fetch", "--quiet", "--prune", remote.as_str()], FETCH_TIMEOUT) {
            tracing::debug!(%error, "worktree sync fetch skipped");
        }
        hub.worktree_cache.invalidate(&first.repo.primary_path);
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
    if let Some((reason, conflicts)) = view.sync_blocker(&base, &target_commit, None) {
        return Ok(refused(reason, conflicts, &view));
    }
    let primary = view.repo.primary_path.clone();
    // Ordinary porcelain status omits ignored files. Have Git itself
    // refuse to overwrite them when checking out the fast-forward target.
    let merged = run(&primary, &["merge", "--ff-only", "--quiet", "--no-overwrite-ignore", &target_commit]);
    hub.worktree_cache.invalidate(&primary);
    let merged = merged?;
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
    /// Remove descendants before their parent (§7 of the lifecycle design).
    #[serde(default)]
    pub include_descendants: bool,
}

/// `git worktree prune`; the paths it forgot. Git never prunes a locked
/// worktree, so a Kode lock on a deleted directory whose session is gone is
/// released first; other tools' locks are left alone.
fn prune(hub: &Hub, view: &View) -> Result<Vec<String>> {
    let repo = &view.repo;
    let dir = repo.dir();
    #[cfg(test)]
    if tests::FAIL_PRUNE_AT.with(|path| path.borrow().as_deref() == Some(dir)) {
        bail!("injected git worktree prune failure");
    }
    for worktree in view.worktrees.iter().filter(|w| w.prunable && !w.session_online && w.lock_reason.as_deref().is_some_and(|r| r.starts_with("kode:"))) {
        let _ = run(dir, &["worktree", "unlock", &worktree.path]);
    }
    let result = git(dir, &["worktree", "prune"]);
    hub.worktree_cache.invalidate(&repo.primary_path);
    result?;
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
    let strict = anchor.is_some();
    let mut skipped = vec![];
    let targets = read_views_reporting(hub, anchor.as_deref(), None, &mut skipped)?;
    let mut pruned = vec![];
    let mut ready = vec![];
    for view in targets {
        if let Some(forgot) = repo_step(prune(hub, &view), &view.repo.primary_path, "prune_failed", strict, &mut skipped)? {
            pruned.extend(forgot);
            ready.push(view.repo);
        }
    }
    let root = effective_root_dir(&integrations::settings(hub)?);
    super::workspaces::unregister_missing_worktrees(hub, &root, &pruned)?;
    if input.prune_only {
        return Ok(json!({"pruned": pruned, "removed": [], "skipped": skipped}));
    }
    let mut removed = vec![];
    for repo in ready {
        let Some(view) = repo_step(view_of(hub, repo.dir()), &repo.primary_path, "refresh_failed", strict, &mut skipped)? else { continue };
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
        let (ordered, refused) = lineage::ordered_targets(chosen, &view.worktrees, input.include_descendants);
        skipped.extend(refused);
        for worktree in ordered {
            match removal::remove(hub, &view, worktree, force) {
                Ok(done) => {
                    if let Some(path) = done["path"].as_str() {
                        super::workspaces::unregister_missing_worktrees(hub, &root, &[path.to_owned()])?;
                    }
                    removed.push(done);
                }
                Err(reason) => skipped.push(json!({"path": worktree.path, "reason": reason})),
            }
        }
    }
    Ok(json!({"pruned": pruned, "removed": removed, "skipped": skipped}))
}

/// Owner sessions nobody will return to. Their lifecycle state, the archive
/// list and closed board tasks are all durable evidence of completion; the
/// cleanup TTL is a grace period for unclaimed worktrees only.
fn finished_owners(hub: &Hub) -> HashSet<String> {
    let mut finished = HashSet::new();
    let mut active = Vec::new();
    let lifecycle = hub.store.document(super::session_lifecycle::DOCUMENT).unwrap_or_default();
    let workspaces = hub.store.document("workspaces").unwrap_or_default();
    finished.extend(super::session_lifecycle::archive_projection(&workspaces["value"], &lifecycle["value"]));
    for (id, row) in super::session_lifecycle::state_document(&lifecycle["value"]) {
        match row.state() {
            super::session_lifecycle::State::Done => { finished.insert(id); }
            super::session_lifecycle::State::Active => active.push(id),
            _ => {}
        }
    }
    let active: HashSet<_> = super::session_lifecycle::expand_ids(hub, &active).into_iter().collect();
    for task in super::ext::tasks::view(hub, None).unwrap_or_default() {
        if matches!(task.status.as_str(), "done" | "cancelled") {
            finished.extend(task.session_uuid.filter(|id| !active.contains(id)));
        }
    }
    // The lifecycle document keys principals, worktrees are bound to native or
    // dsh ids; the session index translates between the two.
    if let Ok(document) = hub.store.document("session-index") {
        if let Some(rows) = document["value"]["native_sessions"].as_array() {
            for row in rows {
                let dsh = row["dsh_session_id"].as_str().unwrap_or_default();
                let native = row["session_id"].as_str().unwrap_or_default();
                if !dsh.is_empty() && !native.is_empty() {
                    if finished.contains(dsh) { finished.insert(native.to_owned()); }
                    if finished.contains(native) { finished.insert(dsh.to_owned()); }
                }
            }
        }
    }
    finished
}

/// Automatic cleanup only touches cleanable, Kode-managed leaves. A completed
/// owner needs no grace period; the TTL stays for unclaimed worktrees (no
/// owner, or an owner with no completion signal yet).
fn auto_cleanup_ready(worktree: &Worktree, at: u64, ttl: u64, finished: &HashSet<String>) -> bool {
    worktree.cleanable
        && worktree.children.is_empty()
        && worktree.is_kode_managed
        && (worktree.owner_session_id.as_deref().is_some_and(|owner| finished.contains(owner))
            || worktree.updated_at.is_some_and(|u| at.saturating_sub(u) >= ttl))
}

/// One background pass: prune, then reclaim Kode-managed worktrees that are
/// cleanable and either owned by a finished session or unchanged for the TTL.
pub fn maintain(hub: &Hub, at: u64) -> Result<Value> {
    let recovered = creation::recover_creations(hub)?;
    let migration = fold_workspaces_once(hub).unwrap_or_else(|error| {
        tracing::warn!(%error, "worktree workspace migration skipped");
        json!({"folded": [], "error": error.to_string()})
    });
    let settings = integrations::settings(hub)?;
    let root = normal(&effective_root_dir(&settings));
    let removal = removal::maintain(hub, &root);
    if settings.worktree_auto_cleanup {
        removal::sweep_shells(&root, &Live::collect(hub));
    }
    let mut gone: Vec<String> = removal["finished"].as_array().into_iter().flatten()
        .filter_map(|row| row["path"].as_str().map(str::to_owned)).collect();
    super::workspaces::unregister_missing_worktrees(hub, &root, &gone)?;
    if !settings.worktree_auto_prune && !settings.worktree_auto_cleanup {
        return Ok(json!({"pruned": [], "removed": [], "skipped": [], "recovered": recovered, "migration": migration["folded"], "removal_finished": removal["finished"], "removal_failed": removal["failed"]}));
    }
    let mut pruned = vec![];
    let mut removed = vec![];
    let ttl = settings.worktree_cleanup_ttl_hours.saturating_mul(3_600_000);
    let finished = finished_owners(hub);
    let mut skipped = vec![];
    for view in read_views_reporting(hub, None, None, &mut skipped)? {
        let mut changed = false;
        if settings.worktree_auto_prune && view.worktrees.iter().any(|w| w.prunable) {
            let Some(forgot) = repo_step(prune(hub, &view), &view.repo.primary_path, "prune_failed", false, &mut skipped)? else { continue };
            changed = !forgot.is_empty();
            pruned.extend(forgot);
        }
        if !settings.worktree_auto_cleanup {
            continue;
        }
        let view = if changed {
            let Some(fresh) = repo_step(view_of(hub, view.repo.dir()), &view.repo.primary_path, "refresh_failed", false, &mut skipped)? else { continue };
            fresh
        } else { view };
        // A parent with children is never reclaimed by the automatic pass.
        // Only ignored files (build artifacts, dependencies) may be thrown
        // away here: `auto_cleanup_ready` guarantees no uncommitted or
        // unpushed work, and `Force::All` stays reserved for confirm_discard.
        for worktree in view.worktrees.iter().filter(|w| auto_cleanup_ready(w, at, ttl, &finished)) {
            match removal::remove(hub, &view, worktree, Force::Ignored) {
                Ok(done) => removed.push(done),
                Err(reason) => tracing::debug!(path = %worktree.path, %reason, "worktree kept"),
            }
        }
    }
    gone.extend(pruned.iter().cloned());
    gone.extend(removed.iter().filter_map(|row| row["path"].as_str().map(str::to_owned)));
    super::workspaces::unregister_missing_worktrees(hub, &root, &gone)?;
    Ok(json!({"pruned": pruned, "removed": removed, "skipped": skipped, "recovered": recovered, "migration": migration["folded"], "removal_finished": removal["finished"], "removal_failed": removal["failed"]}))
}

// ---- reminders and session wiring -------------------------------------------

/// After a turn in a linked worktree whose work is not back in the primary
/// checkout: `(dedup key, notice)`, once per `(path, head, lifecycle)`.
pub(crate) fn idle_reminder(hub: &Hub, cwd: &Path) -> Option<(String, String)> {
    let root = normal(&linked_root(cwd)?);
    let view = scan_repositories(hub, Some(&root), None, &mut vec![], Some(&root), |_, _| {}).ok()?.pop()?;
    let worktree = view.find(&root)?;
    let pending = matches!(worktree.lifecycle.as_str(), "merged" | "merged_pending_sync");
    if worktree.is_primary || worktree.merge_policy == "mr_only" || matches!(worktree.lifecycle.as_str(), "clean" | "synced") || !(worktree.ahead_of_base > 0 || pending) {
        return None;
    }
    let reminder = format!("{}|{}|{}", worktree.path, worktree.head, worktree.lifecycle);
    let disk_id = read_config(Path::new(&worktree.path), view.repo.worktree_config).instance_id;
    let fresh = edit_ledger(hub, false, |ledger, _| {
        let mut current = row(ledger, &worktree.path).unwrap_or_default();
        if current.meta.instance_id.is_some() && current.meta.instance_id != disk_id { return false; }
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

/// The Kode-managed worktree containing `cwd`, if any. Used by
/// `kode_sessions_create` to give a new subtask the caller's checkout as parent.
pub(crate) fn managed_parent(hub: &Hub, cwd: &Path) -> Option<String> {
    let root = linked_root(cwd)?;
    let view = view_of(hub, &root).ok()?;
    let worktree = view.find(&root)?;
    (worktree.is_kode_managed && worktree.instance_id.is_some()).then(|| worktree.path.clone())
}

/// Fold workspace entries that point into Kode-managed worktrees under their
/// primary project (G8). One-shot: a ledger flag makes `maintain` do it once,
/// and the endpoint allows an explicit retry.
pub fn fold_registered_workspaces(hub: &Hub) -> Result<Value> {
    let (_, ledger) = read_ledger(hub)?;
    let managed: HashMap<String, String> = ledger["worktrees"]
        .as_object()
        .into_iter()
        .flat_map(|table| table.iter())
        .filter(|(_, row)| row["instance_id"].is_string())
        .filter_map(|(path, row)| row["primary_path"].as_str().map(|p| (path.clone(), p.to_owned())))
        .collect();

    let workspaces = hub.store.document("workspaces")?;
    let index = hub.store.document("session-index")?;
    let mut value = index["value"].clone();
    if !value.is_object() {
        value = json!({"version": 1});
    }
    if !value["worktreeParents"].is_object() {
        value["worktreeParents"] = json!({});
    }
    let mut folded = vec![];
    for (id, row) in workspaces.pointer("/value/tables/workspaces").and_then(Value::as_object).into_iter().flat_map(|t| t.iter()) {
        let Some(worktree) = row["path"].as_str().map(PathBuf::from) else { continue };
        let Some(root) = linked_root(&worktree) else { continue };
        let Some(primary) = managed.get(&key(&root)).cloned().or_else(|| {
            let common = repository_common_dir(&root).ok()?;
            (common.file_name()? == ".git").then(|| key(common.parent().unwrap()))
        }) else { continue };
        let parent = workspaces
            .pointer("/value/tables/workspaces")
            .and_then(Value::as_object)
            .into_iter()
            .flat_map(|t| t.iter())
            .find(|(other, row)| *other != id && row["path"].as_str().is_some_and(|p| normal(Path::new(p)) == Path::new(&primary)))
            .map(|(id, _)| id.clone());
        let Some(parent) = parent else { continue };
        if value["worktreeParents"][id] == json!(parent) {
            continue;
        }
        value["worktreeParents"][id] = json!(parent);
        folded.push(json!({"workspace_id": id, "parent": parent, "path": key(&root)}));
    }
    if !folded.is_empty() {
        hub.store.save_document("session-index", index["revision"].as_u64().unwrap_or(0), value)?;
    }
    Ok(json!({"folded": folded}))
}

pub fn fold_workspaces_once(hub: &Hub) -> Result<Value> {
    let (_, ledger) = read_ledger(hub)?;
    if ledger["migrations"]["worktree_workspaces"] == true {
        let mut result = fold_registered_workspaces(hub)?;
        result["already_done"] = json!(true);
        return Ok(result);
    }
    let result = fold_registered_workspaces(hub)?;
    update_ledger(hub, |ledger| ledger["migrations"]["worktree_workspaces"] = json!(true))?;
    Ok(result)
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
pub(super) mod tests;

pub(super) fn memory_worktree_paths(hub: &Hub) -> Vec<(String, String)> {
    let Ok((_, ledger)) = read_ledger(hub) else { return Vec::new() };
    ledger["worktrees"].as_object().into_iter().flatten().filter_map(|(path, row)| {
        Some((path.clone(), row["primary_path"].as_str()?.to_owned()))
    }).collect()
}
