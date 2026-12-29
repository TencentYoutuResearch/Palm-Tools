//! One bounded GraphQL lookup for a repository's outstanding heads. Only
//! immutable PR facts are cached. Recheck ancestry against each scan's refs.
use super::*;

pub(super) struct Github {
    pub remote: String,
    repo: String,
    heads: Vec<String>,
    rows: OnceLock<Vec<Value>>,
}

impl Github {
    pub fn detect(config: &str, listed: &[Listed]) -> Option<Self> {
        for remote in ["github", "origin"] {
            let prefix = format!("remote.{remote}.url\n");
            let Some(url) = config
                .split_terminator('\0')
                .find_map(|pair| pair.strip_prefix(&prefix))
            else {
                continue;
            };
            let Some(slug) = [
                "https://github.com/",
                "git@github.com:",
                "ssh://git@github.com/",
            ]
            .iter()
            .find_map(|p| url.strip_prefix(p)) else {
                continue;
            };
            let slug = slug.trim_end_matches('/').trim_end_matches(".git");
            let (owner, name) = slug.split_once('/')?;
            if [owner, name].iter().all(|s| {
                !s.is_empty()
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            }) {
                let heads = listed
                    .iter()
                    .skip(1)
                    .map(|w| w.head.clone())
                    .filter(|h| oid(h))
                    .collect();
                return Some(Self {
                    remote: remote.into(),
                    repo: slug.into(),
                    heads,
                    rows: OnceLock::new(),
                });
            }
        }
        None
    }

    pub fn evidence(&self, dir: &Path, head: &str, base: &str, target: &str) -> Option<Value> {
        let rows = self.rows.get_or_init(|| cached(&self.repo, &self.heads));
        rows.iter()
            .find_map(|pr| verify(dir, pr, head, base, target))
    }
}

fn oid(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn verify(dir: &Path, pr: &Value, head: &str, base: &str, target: &str) -> Option<Value> {
    if pr["state"] != "MERGED" || pr["baseRefName"] != base || pr["headRefOid"] != head {
        return None;
    }
    let merge = pr["mergeCommit"]["oid"].as_str()?;
    if !oid(merge) || !is_ancestor(dir, merge, target) {
        return None;
    }
    // GitHub doesn't publish a merge method. A rebase preserves individual
    // patches; one-commit rewrites can be indistinguishable from a squash.
    let parents = git_opt(dir, &["show", "-s", "--format=%P", merge])?;
    let source = if parents.split_whitespace().count() > 1 {
        "github_pr_merge"
    } else if pr["commits"]["totalCount"].as_u64()? > 1
        && combined_patch_id(dir, &format!("{head}^"), head)
            .ok()
            .flatten()
            .is_some_and(|patch| {
                combined_patch_id(dir, &parents, merge).ok().flatten() == Some(patch)
            })
    {
        "github_pr_rebase"
    } else {
        "github_pr_squash"
    };
    Some(
        json!({"source":source,"pr_number":pr["number"].as_u64()?,"merge_commit":merge,"base_ref":base,"head_ref_oid":head}),
    )
}

type CacheMap = HashMap<String, (Instant, Vec<Value>)>;
static CACHE: OnceLock<Mutex<CacheMap>> = OnceLock::new();
fn cached(repo: &str, heads: &[String]) -> Vec<Value> {
    let cache = CACHE.get_or_init(Default::default);
    {
        let mut map = cache.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, (t, _)| t.elapsed() < Duration::from_secs(60));
        if let Some((_, rows)) = map.get(repo) {
            return rows.clone();
        }
        if map.len() >= 64 {
            return vec![];
        }
        map.insert(repo.into(), (Instant::now(), vec![]));
    }
    let rows = lookup("gh", repo, heads).unwrap_or_default();
    cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(repo.into(), (Instant::now(), rows.clone()));
    rows
}

fn lookup(program: &str, repo: &str, heads: &[String]) -> Option<Vec<Value>> {
    let (owner, name) = repo.split_once('/')?;
    let mut query = format!("{{repository(owner:\"{owner}\",name:\"{name}\"){{");
    for (i, h) in heads.iter().take(100).enumerate() {
        query.push_str(&format!(r#" h{i}:object(oid:"{h}"){{... on Commit{{associatedPullRequests(first:5){{nodes{{number state baseRefName headRefOid mergeCommit{{oid}} commits{{totalCount}}}}}}}}}}"#));
    }
    query.push_str("}}");
    let mut child = Command::new(program)
        .hide_console()
        .args([
            "api",
            "graphql",
            "--hostname",
            "github.com",
            "-f",
            &format!("query={query}"),
        ])
        .env("GH_PROMPT_DISABLED", "1")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(serde_json::from_reader::<_, Value>(stdout));
    });
    let deadline = Instant::now() + Duration::from_secs(4);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return None,
            // subsecond-timer: bounded startup/shutdown retry - poll gh exit until the four-second deadline.
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let data = rx
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .ok()?
        .ok()?;
    Some(
        data["data"]["repository"]
            .as_object()?
            .values()
            .filter_map(|o| o["associatedPullRequests"]["nodes"].as_array())
            .flatten()
            .cloned()
            .collect(),
    )
}

#[cfg(test)]
pub(super) fn seed(repo: &str, rows: Vec<Value>) {
    CACHE
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .insert(repo.into(), (Instant::now(), rows));
}

#[test]
fn missing_gh_yields_no_evidence() {
    assert!(lookup(
        "kode-absent-gh-fixture",
        "fixtures/offline",
        &["a".repeat(40)]
    )
    .is_none());
}
