//! Repository-wide scan primitives. Filesystem hints group candidates, but
//! only Git can select the command directory or interpret a config file.
use super::*;
use parking_lot::{Condvar, Mutex};
use std::{
    fs,
    hash::{DefaultHasher, Hash, Hasher},
    io::Write,
    sync::LazyLock,
};

mod watermark;
pub(super) use watermark::{status, ScanCaches, Status};

// Shared across hubs, maintenance and foreground scans. Never take a main
// permit inside a deep check, or hold one while waiting for the ledger.
pub(super) static MAIN: Slots = Slots::new(SCAN_CONCURRENCY);
pub(super) static DEEP: Slots = Slots::new(DEEP_CONCURRENCY);

pub(super) struct Slots {
    available: Mutex<usize>,
    ready: Condvar,
}

impl Slots {
    const fn new(n: usize) -> Self {
        Self {
            available: Mutex::new(n),
            ready: Condvar::new(),
        }
    }

    pub(super) fn acquire(&self) -> impl Drop + '_ {
        struct Permit<'a>(&'a Slots);
        impl Drop for Permit<'_> {
            fn drop(&mut self) {
                *self.0.available.lock() += 1;
                self.0.ready.notify_one();
            }
        }
        let mut n = self.available.lock();
        while *n == 0 {
            self.ready.wait(&mut n);
        }
        *n -= 1;
        Permit(self)
    }
}

fn common_hint(path: &Path) -> Option<PathBuf> {
    let dot = path.join(".git");
    if dot.is_dir() {
        return Some(normal(&dot));
    }
    let admin = PathBuf::from(removal::gitdir(path)?);
    let common = fs::read_to_string(admin.join("commondir")).ok()?;
    let common = normal(&admin.join(common.trim_end_matches(['\n', '\r'])));
    (admin.parent()? == common.join("worktrees")).then_some(common)
}

pub(super) fn discover(
    paths: Vec<PathBuf>,
    strict: bool,
    skipped: &mut Vec<Value>,
) -> Result<Vec<Repo>> {
    let mut indices = HashMap::new();
    let mut groups = Vec::<Vec<PathBuf>>::new();
    for path in paths {
        let hint = common_hint(&path).unwrap_or_else(|| path.clone());
        let i = *indices.entry(hint).or_insert(groups.len());
        if i == groups.len() {
            groups.push(vec![]);
        }
        groups[i].push(path);
    }
    let opened = parallel_map(groups, |_, candidates| {
        let mut failure = None;
        for path in &candidates {
            // Revalidate one representative, including the existing stale
            // primary fallback. A disappearing candidate cannot hide a peer.
            match Repo::identify(path) {
                Ok((common, dir)) => match Repo::open_known(&dir, common) {
                    Ok(repo) => return (Ok(repo), path.clone(), ""),
                    Err(e) => failure = Some((Err(e), path.clone(), "open_failed")),
                },
                Err(e) => failure = Some((Err(e), path.clone(), "discovery_failed")),
            }
        }
        failure.expect("nonempty candidate group")
    });
    let mut seen = HashSet::new();
    let mut repos = vec![];
    for (result, path, reason) in opened {
        if let Some(repo) = repo_step(result, &path, reason, strict, skipped)? {
            if seen.insert(repo.common_dir.clone()) {
                repos.push(repo);
            }
        }
    }
    Ok(repos)
}

// Drain output concurrently: either side of a large batch can fill a pipe.
fn batch(dir: &Path, args: &[&str], input: &[u8]) -> Option<String> {
    let mut child = command(dir, args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdin = child.stdin.take()?;
    std::thread::scope(|scope| {
        let writer = scope.spawn(move || stdin.write_all(input));
        let out = child.wait_with_output().ok()?;
        writer.join().ok()?.ok()?;
        out.status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).into_owned())
    })
}

pub(super) fn repo_config(dir: &Path, listed: &[Listed]) -> (bool, Option<u64>, Option<Arc<github::Github>>) {
    let Ok(config) = git(dir, &["config", "--list", "--null"]) else {
        return (has_worktree_config(dir), None, None);
    };
    let mut enabled = false;
    let mut hash = DefaultHasher::new();
    let mut trusted = true;
    for pair in config.split_terminator('\0') {
        let (key, value) = pair.split_once('\n').unwrap_or((pair, "true"));
        // These can select different external inputs for different checkouts.
        // A hash of the representative checkout alone is insufficient.
        if key.starts_with("includeif.")
            || matches!(
                key,
                "core.worktree" | "core.excludesfile" | "core.attributesfile"
            )
        {
            trusted = false;
        }
        if key == "extensions.worktreeconfig" {
            enabled = match value.to_ascii_lowercase().as_str() {
                "true" | "yes" | "on" | "1" => true,
                "false" | "no" | "off" | "0" | "" => false,
                _ => has_worktree_config(dir),
            };
        }
        // Never retain config contents (which may include credentials).
        if !key.starts_with("kode.") {
            pair.hash(&mut hash);
        }
    }
    if let Some(root) = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".config")))
    {
        for file in ["git/ignore", "git/attributes"] {
            match fs::metadata(root.join(file)) {
                Ok(m) => {
                    m.len().hash(&mut hash);
                    m.modified().ok().hash(&mut hash);
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => trusted = false,
            }
        }
    }
    (enabled, trusted.then(|| hash.finish()), github::Github::detect(&config, listed).map(Arc::new))
}

type Configs = HashMap<PathBuf, (bool, Meta)>;

pub(super) fn configs(repo: &Repo, enabled: bool) -> Configs {
    batch_configs(repo, enabled).unwrap_or_else(|| {
        // An unreadable or unusual file must not affect another checkout's
        // identity. Fall back to Git's original isolated reads.
        repo.listed
            .iter()
            .map(|e| (e.path.clone(), (enabled, read_config(&e.path, enabled))))
            .collect()
    })
}

fn batch_configs(repo: &Repo, enabled: bool) -> Option<Configs> {
    let mut result = Configs::new();
    let mut files = vec![];
    let mut input = Vec::new();
    // One parser, separate sections. A fresh section boundary cannot collide
    // with a user key. Like `config --worktree`, do not expand includes.
    let section = format!("kodescan{}", uuid::Uuid::new_v4().simple());
    for entry in &repo.listed {
        let path = &entry.path;
        result.insert(path.clone(), (enabled, Meta::default()));
        if !path.is_dir() {
            continue;
        }
        let admin = if let Some(admin) = removal::gitdir(path) {
            PathBuf::from(admin)
        } else if enabled && path == &repo.primary_path && repo.primary_error.is_none() {
            repo.common_dir.clone()
        } else {
            continue;
        };
        let file = admin.join("config.worktree");
        if !file.try_exists().ok()? {
            continue;
        }
        let bytes = fs::read(file).ok()?;
        if bytes.contains(&0)
            || bytes.starts_with(b"\xef\xbb\xbf")
            || bytes.trim_ascii_end().ends_with(b"\\")
        {
            return None;
        }
        writeln!(input, "[{section}]\nstart = {}", files.len()).ok()?;
        input.extend_from_slice(&bytes);
        input.push(b'\n');
        files.push(path);
    }
    if files.is_empty() {
        return Some(result);
    }
    let out = batch(
        repo.dir(),
        &["config", "--list", "--null", "--no-includes", "--file", "-"],
        &input,
    )?;
    let marker = format!("{section}.start");
    let mut parsed = Vec::<String>::new();
    for pair in out.split_terminator('\0') {
        let (name, value) = pair.split_once('\n').unwrap_or((pair, ""));
        if name == marker {
            if value.parse::<usize>().ok()? != parsed.len() {
                return None;
            }
            parsed.push(String::new());
        } else if name.starts_with("kode.") {
            parsed.last_mut()?.push_str(&format!("{name} {value}\n"));
        }
    }
    if files.len() != parsed.len() {
        return None;
    }
    for (path, text) in files.into_iter().zip(parsed) {
        result.get_mut(path)?.1 = Meta::from_config(&text);
    }
    Some(result)
}

type Pair = (PathBuf, String, String);
pub(super) static DIVERGENCE: LazyLock<ScanCache<Pair, (u64, u64)>> =
    LazyLock::new(|| ScanCache::new(Duration::MAX, MAX_MEMO_ENTRIES));
static COUNTS: LazyLock<ScanCache<(PathBuf, Vec<String>), u64>> =
    LazyLock::new(|| ScanCache::new(Duration::MAX, MAX_MEMO_ENTRIES));

impl RepoRefs {
    pub(super) fn unpushed(
        &self,
        repo: &Repo,
        head: &str,
        upstream: Option<&str>,
        base: Option<&str>,
    ) -> u64 {
        let mut args = vec![
            "rev-list".to_owned(),
            "--count".to_owned(),
            head.to_owned(),
            "--not".to_owned(),
        ];
        let mut stable = self.stable_graph && self.complete && is_oid(head);
        if let Some(up) = upstream {
            let oid = self.oids.get(up).map(String::as_str).unwrap_or(up);
            stable &= is_oid(oid);
            args.push(oid.to_owned());
        } else {
            // Freeze --remotes at the same ref snapshot as the cache key.
            // Avoid unbounded keys and argv on repositories with many refs.
            if self.complete && self.remotes.len() <= 128 {
                args.extend(self.remotes.iter().cloned());
            } else {
                stable = false;
                args.push("--remotes".to_owned());
            }
            args.extend(base.map(str::to_owned));
        }
        let read = || -> Result<u64> {
            let args: Vec<_> = args.iter().map(String::as_str).collect();
            Ok(git(repo.dir(), &args)?.parse()?)
        };
        if stable {
            COUNTS
                .get_or_try_init((self.common.clone(), args.clone()), read)
                .map(|n| *n)
        } else {
            read()
        }
        .unwrap_or(0)
    }

    pub(super) fn batch_trees(&self, view: &View, configs: &Configs, ledger: &Value) {
        let mut oids = HashSet::new();
        for entry in &view.repo.listed {
            if is_oid(&entry.head) {
                oids.insert(entry.head.clone());
            }
            let stored = row(ledger, &entry.path.to_string_lossy()).unwrap_or_default();
            let base = configs[&entry.path]
                .1
                .base_branch
                .as_ref()
                .or(stored.meta.base_branch.as_ref())
                .unwrap_or(&view.expected_branch);
            for prefix in ["refs/heads/", "refs/remotes/origin/"] {
                if let Some(oid) = self.oids.get(&format!("{prefix}{base}")) {
                    oids.insert(oid.clone());
                }
            }
        }
        if oids.is_empty() {
            return;
        }
        let mut input = Vec::new();
        for oid in &oids {
            writeln!(input, "{oid}^{{tree}}").unwrap();
        }
        let Some(out) = batch(
            view.repo.dir(),
            &["cat-file", "--batch-check=%(objectname) %(objecttype)"],
            &input,
        ) else {
            return;
        };
        let mut trees = self.trees.lock().unwrap_or_else(|p| p.into_inner());
        for (oid, line) in oids.iter().zip(out.lines()) {
            if let Some(tree) = line.strip_suffix(" tree").filter(|s| is_oid(s)) {
                trees.insert(oid.clone(), Some(tree.to_owned()));
            }
        }
    }
}
