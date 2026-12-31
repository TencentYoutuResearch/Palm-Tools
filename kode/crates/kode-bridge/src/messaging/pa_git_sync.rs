//! PA has an independent history even when sharing the memory vault's transport.
//! Only stage allowlisted files. Never relay command output (it may echo credentials).
use super::{ext, pa_home::*, pa_local, Hub};
use crate::now_ms;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
    time::Duration,
};
use tokio::sync::Mutex;

#[derive(Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Config {
    inherit_memory_remote: bool,
    remote: Option<String>,
    branch: String,
    auto_sync: bool,
    auto_push: bool,
    /// Owner-controlled from Shared memory → Git settings. Old configs without
    /// the field keep backing up PA on the `kode-pa` branch.
    #[serde(default = "default_backup_pa")]
    backup_pa: bool,
}
fn default_backup_pa() -> bool {
    true
}
impl Default for Config {
    fn default() -> Self {
        Self {
            inherit_memory_remote: true,
            remote: None,
            branch: "kode-pa".into(),
            auto_sync: true,
            auto_push: true,
            backup_pa: true,
        }
    }
}
const IGNORE:&str="*\n!.gitignore\n!AGENT.md\n!AGENTS.md\n!CLAUDE.md\n!MEMORY.md\n!SOP.md\n!pa.json\n!avatars/\n!avatars/*\n!reflections/\n!reflections/*.json\n!reflections/*.md\n!state/\n!state/profile.json\n!state/revisions.json\n!state/proposals.json\nsignal_queue.jsonl\n.sync-*.json\n.conflict-*.json\n.private/\n";

fn safe_dir(root: &Path, name: &str) -> Result<PathBuf> {
    let path = root.join(name);
    if path.is_symlink() {
        return Err(io("unsafe PA directory"));
    }
    fs::create_dir_all(&path).map_err(io)?;
    Ok(path)
}
fn remote_ok(s: &str) -> bool {
    if s.is_empty() || s.starts_with('-') || s.contains("::") || s.chars().any(char::is_control) {
        return false;
    }
    if Path::new(s).is_absolute() {
        return true;
    }
    if s.chars().any(char::is_whitespace) {
        return false;
    }
    if let Ok(url) = reqwest::Url::parse(s) {
        return matches!(url.scheme(), "https" | "http" | "ssh" | "file")
            && (url.has_host() || url.scheme() == "file")
            && !url.host_str().is_some_and(|host| host.starts_with('-'));
    }
    s.starts_with("git@")
        && s.split_once(':').is_some_and(|(host, path)| {
            host.len() > 4
                && !host.starts_with("git@-")
                && !path.is_empty()
                && !path.starts_with('-')
        })
}
fn mask(s: &str) -> String {
    if let Ok(mut url) = reqwest::Url::parse(s) {
        url.set_query(None);
        url.set_fragment(None);
        if !url.username().is_empty() || url.password().is_some() {
            let _ = url.set_password(None);
            let _ = url.set_username("***");
        }
        return url.to_string();
    }
    s.to_owned()
}
fn allowed(path: &str) -> bool {
    match path.split_once('/') {
        None => matches!(
            path,
            ".gitignore" | "AGENT.md" | "AGENTS.md" | "CLAUDE.md" | "MEMORY.md" | "SOP.md" | "pa.json"
        ),
        Some(("state", file)) => {
            matches!(file, "profile.json" | "revisions.json" | "proposals.json")
        }
        Some(("avatars", file)) => file.split_once('.').is_some_and(|(id, ext)| {
            id.len() == 64
                && id.bytes().all(|b| b.is_ascii_hexdigit())
                && matches!(ext, "png" | "jpg" | "gif" | "webp")
        }),
        Some(("reflections", file)) => file.split_once('.').is_some_and(|(day, ext)| {
            matches!(ext, "md" | "json")
                && chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d").is_ok()
        }),
        _ => false,
    }
}

struct Repo<'a>(&'a Path);
impl Repo<'_> {
    // All callers run on the blocking pool. Bound both output collection and process lifetime.
    fn run(&self, args: &[&str]) -> Result<(bool, String)> {
        let mut cmd = tokio::process::Command::new("git");
        cmd.current_dir(self.0)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_ALLOW_PROTOCOL", "https:http:ssh:file")
            .env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes")
            .stdin(std::process::Stdio::null())
            .args([
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "commit.gpgsign=false",
                "-c",
                "core.autocrlf=false",
            ])
            .args(args)
            .kill_on_drop(true);
        for key in [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_COMMON_DIR",
        ] {
            cmd.env_remove(key);
        }
        let out = tokio::runtime::Handle::current()
            .block_on(async { tokio::time::timeout(Duration::from_secs(15), cmd.output()).await })
            .map_err(|_| io("PA Git timeout"))?
            .map_err(|_| io("cannot run git"))?;
        Ok((
            out.status.success(),
            String::from_utf8_lossy(&out.stdout).trim_end().to_owned(),
        ))
    }
    fn git(&self, args: &[&str]) -> Result<String> {
        let (ok, s) = self.run(args)?;
        if ok {
            Ok(s)
        } else {
            Err(io(format!("PA Git {} failed", args[0])))
        }
    }
    fn init(&self, branch: &str) -> Result<()> {
        if matches!(branch, "HEAD" | "@")
            || branch.starts_with('-')
            || branch.chars().any(char::is_whitespace)
            || !self
                .run(&["check-ref-format", &format!("refs/heads/{branch}")])?
                .0
        {
            return Err(bad("invalid branch"));
        }
        if self.0.join(".git").is_symlink() {
            return Err(io("unsafe PA repository"));
        }
        if !self.0.join(".git").exists() {
            self.git(&["init", "-b", branch])?;
        } else if !self.0.join(".git").is_dir() || self.0.join(".git").is_symlink() {
            return Err(io("unsafe PA repository"));
        }
        for (key, value) in [("user.name", "Kode PA"), ("user.email", "pa@kode.local")] {
            if self.run(&["config", "--get", key])?.1.is_empty() {
                self.git(&["config", "--local", key, value])?;
            }
        }
        if self.git(&["symbolic-ref", "--short", "HEAD"])? != branch {
            self.git(&["branch", "-m", branch])?;
        }
        if fs::read_to_string(self.0.join(".gitignore"))
            .as_deref()
            .ok()
            != Some(IGNORE)
        {
            write(self.0, ".gitignore", IGNORE)?;
        }
        Ok(())
    }
    fn head(&self) -> Option<String> {
        self.git(&["rev-parse", "--verify", "HEAD"]).ok()
    }
    fn validate(&self, tree: &str) -> Result<()> {
        let listing = self.git(&["ls-tree", "-r", "-z", tree])?;
        let mut paths = Vec::<&str>::new();
        for row in listing.split_terminator('\0') {
            let (_, path) = row.split_once('\t').ok_or_else(|| io("invalid Git tree"))?;
            if !row.starts_with("100644 blob ") || !allowed(path) {
                return Err(io("unexpected PA Git path or mode"));
            }
            paths.push(path);
        }
        // Native rule mirrors are optional for older trees and MEMORY.md is not
        // seeded, so a complete tree has six required paths.
        const REQUIRED: [&str; 6] = [
            "AGENT.md", "SOP.md", "pa.json", "state/profile.json",
            "state/revisions.json", "state/proposals.json",
        ];
        if !REQUIRED.iter().all(|path| paths.contains(path)) {
            return Err(io("incomplete PA Git tree"));
        }
        Ok(())
    }
    fn commit(&self) -> Result<()> {
        // `git add` fails on a pathspec that matches nothing. New homes have
        // no MEMORY.md; legacy ones keep them staged read-only.
        let candidates = [
            ".gitignore", "AGENT.md", "AGENTS.md", "CLAUDE.md", "MEMORY.md", "SOP.md",
            "pa.json", "state", "avatars", "reflections",
        ];
        let present: Vec<&str> = candidates
            .iter()
            .copied()
            .filter(|path| self.0.join(path).exists())
            .collect();
        let mut args = vec!["add", "-A", "--"];
        args.extend(present);
        self.git(&args)?;
        self.validate(&self.git(&["write-tree"])?)?;
        if !self.run(&["diff", "--cached", "--quiet"])?.0 {
            self.git(&["commit", "-m", "Update PA documents and state"])?;
        }
        Ok(())
    }
    fn pull(&self, branch: &str, pristine: bool, hub: &Arc<Hub>) -> Result<bool> {
        let reference = format!("refs/heads/{branch}");
        if self
            .git(&["ls-remote", "--heads", "origin", &reference])?
            .is_empty()
        {
            return Ok(false);
        }
        self.git(&["fetch", "--no-tags", "origin", &reference])?;
        let remote = self.git(&["rev-parse", "FETCH_HEAD"])?;
        let local = self.git(&["rev-parse", "HEAD"])?;
        if self
            .run(&["merge-base", "--is-ancestor", &remote, &local])?
            .0
        {
            return Ok(false);
        }
        self.validate(&remote)?;
        let next = if pristine
            || self
                .run(&["merge-base", "--is-ancestor", &local, &remote])?
                .0
        {
            remote
        } else {
            let (ok, tree) = self.run(&[
                "merge-tree",
                "--write-tree",
                "--allow-unrelated-histories",
                &local,
                &remote,
            ])?;
            if !ok {
                write(
                    self.0,
                    &format!(".conflict-git-{remote}.json"),
                    &json!({"local":local,"remote":remote,"details":tree}).to_string(),
                )?;
                return Err(io("PA Git conflict; local history retained"));
            }
            self.validate(&tree)?;
            self.git(&[
                "commit-tree",
                &tree,
                "-p",
                &local,
                "-p",
                &remote,
                "-m",
                "Merge PA updates",
            ])?
        };
        // Recheck the exported DB after network I/O. A newer local write
        // will be committed and merged on the next pass.
        let _writes = pa_local::WRITES.blocking_lock();
        let _gate = hub.ext.approval_gate.lock();
        let state = self.0.join("state");
        let (tasks, revisions) = ext::git_records(hub)?;
        if portable_profile(hub)? != load_json(&state.join("profile.json"))?
            || tasks != load_json(&state.join("proposals.json"))?
            || revisions != load_json(&state.join("revisions.json"))?
        {
            changed(hub);
            return Err(io("local PA state changed during fetch"));
        }
        let old = config(self.0)?;
        // Refresh the relay record mirror after an import, even on a live socket.
        let private = safe_dir(self.0, ".private")?;
        // Two-tree checkout refuses to clobber concurrent unstaged edits.
        self.git(&["read-tree", "-m", "-u", &local, &next])?;
        let relock=|tree:&str|->Result<()>{
            let mut files=vec![];
            for name in ["AGENT.md","SOP.md","pa.json"]{
                let digest=hash(&read(self.0,name)?);
                if self.git(&["hash-object","--",name])?!=self.git(&["rev-parse",&format!("{tree}:{name}")])?{
                    return Err(io("PA checkout does not match validated tree"));
                }
                files.push((name,digest));
            }
            super::pa_home::file_guard::checked_out(self.0,&files)
        };
        if let Err(error) = relock(&next).and_then(|_|import(self.0, hub)) {
            self.git(&["read-tree", "-m", "-u", &next, &local])?;
            relock(&local)?;
            return Err(error);
        }
        self.git(&["update-ref", "HEAD", &next, &local])?;
        write(&private, "imported", &next)?;
        if let Some(ctx) = hub.ctx.upgrade() {
            if old["name"] != config(self.0)?["name"] {
                super::pa_identity::refresh_title(&ctx);
            }
            crate::cloud_sync::CloudSyncManager::notify_pa_changed(&ctx);
            let hub = hub.clone();
            tokio::spawn(async move {
                if let Err(error) = pa_local::deliver_git_delta(ctx, hub).await {
                    tracing::warn!(?error, "PA Git delta deferred until next turn");
                }
            });
        }
        Ok(true)
    }
}

fn load_json(path: &Path) -> Result<Value> {
    if path.is_symlink() {
        return Err(io("unsafe PA Git file"));
    }
    serde_json::from_slice(&fs::read(path).map_err(io)?).map_err(|_| io("invalid PA Git JSON"))
}
fn portable_profile(hub:&Hub)->Result<Value>{
    let mut profile=json!(pa_local::git_profile(hub)?);
    pa_local::runtime_profile::strip(&mut profile);
    profile["delivery_policies"]=json!(ext::pa_proxy::portable_rules(hub)?);
    Ok(profile)
}
fn snapshot(dir: &Path, hub: &Hub) -> Result<bool> {
    let state = safe_dir(dir, "state")?;
    safe_dir(dir, "avatars")?;
    let c = resource_locked(hub, "config", None)?;
    if load_json(&dir.join("pa.json"))?.get("home_dir").is_some() {
        persist(dir, &c)?;
    }
    let (tasks, revisions) = ext::git_records(hub)?;
    let profile = pa_local::git_profile(hub)?;
    let mut clean = pristine("config", &c)
        && tasks == json!([])
        && revisions == json!([])
        && profile == Default::default()
        && ext::pa_proxy::portable_rules(hub)?.is_empty()
        && fs::read_dir(dir.join("reflections"))
            .map_err(io)?
            .next()
            .is_none();
    for path in ["files/AGENT.md", "files/SOP.md"] {
        clean &= pristine(path, &resource_locked(hub, path, None)?);
    }
    for (name, value) in [
        ("profile.json", portable_profile(hub)?),
        ("proposals.json", tasks),
        ("revisions.json", revisions),
    ] {
        let text = serde_json::to_string_pretty(&value).map_err(io)?;
        if fs::read_to_string(state.join(name)).ok().as_ref() != Some(&text) {
            write(&state, name, &text)?;
        }
    }
    Ok(clean)
}
fn import(dir: &Path, hub: &Hub) -> Result<()> {
    let state = safe_dir(dir, "state")?;
    let mut raw=load_json(&state.join("profile.json"))?;
    let fields=raw.as_object_mut().ok_or_else(||io("invalid PA profile"))?;
    let portable=fields.remove("delivery_policies").or_else(||fields.remove("dod_rules"));
    let rules:Vec<kode_relay_protocol::PaDodRule>=serde_json::from_value(portable.unwrap_or(json!([]))).map_err(io)?;
    let profile = pa_local::runtime_profile::deserialize(raw).map_err(io)?;
    let agent = managed(&read(dir, "AGENT.md")?);
    let c = config(dir)?;
    ext::restore_git_records(
        hub,
        load_json(&state.join("proposals.json"))?,
        load_json(&state.join("revisions.json"))?,
    )?;
    pa_local::restore_git_profile(hub, profile)?;
    if !rules.is_empty() && ext::pa_proxy::portable_rules(hub)?!=rules {
        ext::pa_proxy::import_owner(hub,&rules,false,Default::default())?;
    }
    persist(dir, &c)?;
    write(dir, "AGENT.md", &agent)?;
    super::pa_home::sync_rules(dir, hub)
}
// Compare destinations only. Never rewrite the transport used by Git.
fn repository_identity(remote: &str) -> String {
    let remote = remote.trim();
    let name = if remote.contains("://") {
        reqwest::Url::parse(remote).map_or_else(
            |_| remote.to_owned(),
            |url| {
                let host = url.host_str().unwrap_or_default();
                let port = url
                    .port()
                    .filter(|&p| !(url.scheme() == "ssh" && p == 22))
                    .map(|p| format!(":{p}"))
                    .unwrap_or_default();
                format!("{host}{port}/{}", url.path().trim_start_matches('/'))
            },
        )
    } else if let Some((host, path)) = remote.split_once(':').filter(|(h, _)| !h.contains('/')) {
        format!(
            "{}/{}",
            host.rsplit('@').next().unwrap_or(host),
            path.trim_start_matches('/')
        )
    } else {
        remote.to_owned()
    };
    let name = name.trim_end_matches('/').to_ascii_lowercase();
    name.strip_suffix(".git").unwrap_or(&name).to_owned()
}

fn effective(c: &Config, memory: &kode_memory::git_sync::SyncConfig) -> Result<Option<String>> {
    let memory_remote = memory.remote.as_deref().filter(|s| !s.is_empty());
    let remote = c.remote.clone().filter(|s| !s.is_empty()).or_else(|| {
        memory_remote
            .filter(|_| c.inherit_memory_remote)
            .map(str::to_owned)
    });
    if let (Some(pa), Some(vault)) = (&remote, memory_remote) {
        if memory.branch == c.branch && repository_identity(pa) == repository_identity(vault) {
            return Err(bad("PA and memory branches must differ"));
        }
    }
    if remote.as_deref().is_some_and(|s| !remote_ok(s)) {
        return Err(bad("invalid Git remote"));
    }
    Ok(remote)
}
fn worker(dir: &Path, hub: &Arc<Hub>, method: &str, body: Value) -> Result<Value> {
    let private = safe_dir(dir, ".private")?;
    let path = private.join("git_sync.json");
    let mut settings = if path.exists() {
        load_json(&path)?
    } else {
        json!(Config::default())
    };
    if method == "PUT" {
        for (k, v) in body.as_object().ok_or_else(|| bad("expected object"))? {
            if k == "remote"
                && v.as_str().is_some_and(|s| s.contains("***"))
                && settings[k]
                    .as_str()
                    .is_some_and(|s| v.as_str() == Some(mask(s).as_str()))
            {
                continue;
            }
            settings[k] = if k == "remote" && v == "" {
                Value::Null
            } else {
                v.clone()
            };
        }
    }
    let c: Config = serde_json::from_value(settings).map_err(|_| bad("invalid Git settings"))?;
    if method == "POST" && !c.backup_pa {
        return Err(bad("PA Git backup is disabled"));
    }
    let root = hub
        .memory
        .lock()
        .as_ref()
        .map(|m| m.root.clone())
        .unwrap_or_else(crate::resolve_memory_root);
    let memory =
        kode_memory::git_sync::load_config(&root).map_err(|_| io("invalid memory Git config"))?;
    let remote = effective(&c, &memory)?;
    let repo = Repo(dir);
    repo.init(&c.branch)?;
    if method == "PUT" || !path.exists() {
        write(&private, "git_sync.json", &json!(c).to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).map_err(io)?;
        }
    }
    let status_path = private.join("status.json");
    let mut status = load_json(&status_path).unwrap_or(json!({}));
    let destination = hash(&json!([remote, c.branch]).to_string());
    if status["destination"] != destination {
        status = json!({"destination":destination});
    }
    if c.backup_pa && (method == "POST" || (method == "AUTO" && c.auto_sync)) {
        let mut sync = || -> Result<()> {
            let pristine = {
                let _writes = pa_local::WRITES.blocking_lock();
                let _gate = hub.ext.approval_gate.lock();
                if dir.join("state/profile.json").is_file()
                    && !private.join("initialized").exists()
                    && pa_local::git_profile(hub)? == Default::default()
                {
                    import(dir, hub)?;
                }
                let clean = snapshot(dir, hub)?;
                repo.commit()?;
                write(&private, "initialized", "1")?;
                clean && status["last_sync_at_ms"].is_null()
            };
            if let Some(url) = remote.as_deref() {
                repo.git(&["config", "--local", "remote.origin.url", url])?;
                if repo.pull(&c.branch, pristine, hub)? {
                    repo.commit()?;
                }
                if method == "POST" || c.auto_push {
                    repo.git(&[
                        "push",
                        "-u",
                        "origin",
                        &format!("HEAD:refs/heads/{}", c.branch),
                    ])?;
                    status["pushed"] = json!(repo.head());
                }
                status["last_sync_at_ms"] = json!(now_ms());
            }
            Ok(())
        };
        status["last_error"] = json!(sync().err().map(|e| e.1));
        write(&private, "status.json", &status.to_string())?;
    }
    let head = repo.head();
    let dirty = !repo.git(&["status", "--porcelain"])?.is_empty();
    let mut v = json!(c);
    v["remote"] = json!(c.remote.as_deref().map(mask));
    v["effective_remote"] = json!(remote.as_deref().map(mask));
    v["head_sha"] = json!(head);
    v["dirty"] = json!(dirty);
    v["sync_pending"] = json!(
        dirty
            || remote.is_some()
                && (head.is_none()
                    || status["pushed"] != v["head_sha"]
                    || !status["last_error"].is_null())
    );
    for key in ["last_sync_at_ms", "last_error"] {
        v[key] = status[key].clone();
    }
    Ok(v)
}

/// Read-only probe for Shared memory → Git settings. It must not create a PA
/// repository just to display the backup switch.
pub(super) fn backup_enabled(hub: &Hub) -> bool {
    let Ok(dir) = ensure_pa_home(hub) else {
        return true;
    };
    let path = dir.join(".private/git_sync.json");
    if !path.is_file() {
        return true;
    }
    serde_json::from_value::<Config>(load_json(&path).unwrap_or_default())
        .map(|config| config.backup_pa)
        .unwrap_or(true)
}

pub(super) fn check_memory_target(
    dir: &Path,
    memory: &kode_memory::git_sync::SyncConfig,
) -> Result<()> {
    let path = dir.join(".private/git_sync.json");
    let c = if path.try_exists().map_err(io)? {
        serde_json::from_value(load_json(&path)?).map_err(|_| bad("invalid PA Git settings"))?
    } else {
        Config::default()
    };
    effective(&c, memory).map(|_| ())
}

// Serialize both configuration writes with PA sync, including the final push.
pub(super) async fn lock_target(hub: &Hub) -> Result<(PathBuf, tokio::sync::OwnedMutexGuard<()>)> {
    static LOCKS: LazyLock<parking_lot::Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> =
        LazyLock::new(Default::default);
    let dir = ensure_pa_home(hub)?;
    let lock = LOCKS.lock().entry(dir.clone()).or_default().clone();
    let guard = lock.lock_owned().await;
    Ok((dir, guard))
}

pub(super) async fn request(hub: &Arc<Hub>, method: &str, body: Value) -> Result<Value> {
    let (dir, guard) = lock_target(hub).await?;
    let hub = hub.clone();
    let method = method.to_owned();
    tokio::task::spawn_blocking(move || {
        let _guard = guard;
        worker(&dir, &hub, &method, body)
    })
    .await
    .map_err(|_| io("PA Git worker stopped"))?
}
pub(super) fn changed(hub: &Hub) {
    hub.git_changed.notify_one();
}
pub(super) fn start(hub: &Arc<Hub>) {
    let mut stop = hub.ext.stop_signal();
    let signal = hub.git_changed.clone();
    let weak = Arc::downgrade(hub);
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(300));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {_=stop.changed()=>break,_=tick.tick()=>{},_=signal.notified()=>{}}
            tokio::time::sleep(Duration::from_secs(1)).await;
            let Some(hub) = weak.upgrade() else { break };
            match request(&hub, "AUTO", Value::Null).await {
                Ok(status) if status["auto_sync"] == true => {
                    if let Some(ctx) = hub.ctx.upgrade() {
                        super::pa_home::sync(&ctx, &hub).await;
                    }
                }
                Err(_) => tracing::warn!("PA Git synchronization unavailable"),
                _ => {}
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::super::pa_home;
    use super::*;
    #[test]
    fn explicit_remote_cannot_alias_memory_branch() {
        let memory = kode_memory::git_sync::SyncConfig {
            remote: Some("https://user:token@Example.org/Team/Repo.git".into()),
            branch: "main".into(),
            ..Default::default()
        };
        for remote in [
            "git@example.org:team/repo",
            "ssh://git@example.org:22/team/repo.git",
            "https://example.org/team/repo/",
        ] {
            for inherit_memory_remote in [false, true] {
                let mut c = Config {
                    remote: Some(remote.into()),
                    inherit_memory_remote,
                    ..Default::default()
                };
                assert_eq!(effective(&c, &memory).unwrap().as_deref(), Some(remote));
                c.branch = "main".into();
                assert_eq!(effective(&c, &memory).unwrap_err().0, 400);
                c.remote = Some("git@example.org:other/repo".into());
                assert!(effective(&c, &memory).is_ok());
            }
        }
    }

    #[test]
    fn memory_branch_change_checks_saved_and_inherited_pa_targets() {
        let tmp = tempfile::tempdir().unwrap();
        let mut memory = kode_memory::git_sync::SyncConfig {
            remote: Some("https://example.org/team/repo".into()),
            branch: "kode-pa".into(),
            ..Default::default()
        };
        assert!(check_memory_target(tmp.path(), &memory).is_err());
        let private = safe_dir(&tmp.path().canonicalize().unwrap(), ".private").unwrap();
        write(
            &private,
            "git_sync.json",
            &json!({
                "remote":"git@example.org:team/repo.git", "inherit_memory_remote":false,
                "branch":"custom"
            })
            .to_string(),
        )
        .unwrap();
        assert!(check_memory_target(tmp.path(), &memory).is_ok());
        memory.branch = "custom".into();
        assert!(check_memory_target(tmp.path(), &memory).is_err());
    }

    #[test]
    fn reject_unsafe_transport() {
        for s in [
            "-upload-pack",
            "ext::sh",
            "foo::bar",
            "ssh://-bad/x",
            "git@-o:foo",
            "https://host/\n",
        ] {
            assert!(!remote_ok(s), "{s}")
        }
        let s = mask("https://token:secret@host/repo?key=secret");
        assert!(!s.contains("secret") && !s.contains("token"));
    }
    #[tokio::test]
    async fn bare_migration() {
        let tmp = tempfile::tempdir().unwrap();
        let remote = tmp.path().join("repo.git");
        assert!(std::process::Command::new("git")
            .args(["init", "--bare"])
            .arg(&remote)
            .status()
            .unwrap()
            .success());
        let device = |name: &str| {
            let base = tmp.path().join(name);
            let ctx = crate::build_test_ctx(Default::default(), "fixture".into());
            kode_memory::git_sync::save_config(
                &base.join("memory"),
                &kode_memory::git_sync::SyncConfig {
                    remote: Some(remote.display().to_string()),
                    ..Default::default()
                },
            )
            .unwrap();
            let hub = Hub::open(
                super::super::Config {
                    node_id: name.into(),
                    database: base.join("db.sqlite"),
                    peers: vec![],
                },
                &ctx,
            )
            .unwrap();
            let vault = base.join("memory");
            *hub.memory.lock() = Some(Arc::new(crate::MemoryHandle {
                root: vault.clone(),
                store: Mutex::new(kode_memory::MemoryStore::open(&vault).unwrap()),
                budget: Mutex::new(kode_memory::budget::BudgetStore::open(&vault).unwrap()),
            }));
            (ctx, hub, base.join("pa"))
        };
        let (a, ha, dir) = device("device-a");
        let options = serde_json::from_value(json!({
            "remote": remote, "branch": "kode-pa", "auto_push": false,
            "auto_sync": false, "sync_pending": false
        }))
        .unwrap();
        let error = super::super::integrations::memory_git_configure(&ha, options)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("branches must differ"));
        let vault = tmp.path().join("device-a/memory");
        assert_ne!(
            kode_memory::git_sync::load_config(&vault).unwrap().branch,
            "kode-pa"
        );
        let (_, disabled, _) = device("disabled");
        request(&disabled, "PUT", json!({"remote":remote,"inherit_memory_remote":false})).await.unwrap();
        let status = request(&disabled, "PUT", json!({"backup_pa":false})).await.unwrap();
        assert_eq!(status["inherit_memory_remote"], false);
        let reported = std::path::Path::new(status["remote"].as_str().unwrap());
        assert_eq!(reported.canonicalize().unwrap(), remote.canonicalize().unwrap());
        assert!(request(&disabled, "POST", Value::Null).await.unwrap_err().1.contains("disabled"));
        for branch in ["-upload-pack", "bad branch", "a..b", "a~1", "a:b"] {
            assert_eq!(
                request(&ha, "PUT", json!({"branch":branch}))
                    .await
                    .unwrap_err()
                    .0,
                400
            );
        }
        for patch in [
            json!({"avatar":"gallery/../evil"}),
            json!({"avatar":"/file"}),
            json!({"name":"a".repeat(81)}),
        ] {
            assert_eq!(resource(&ha, "config", Some(&patch)).unwrap_err().0, 400);
        }
        let gallery = tmp.path().join("gallery");
        fs::create_dir_all(gallery.join("gallery")).unwrap();
        fs::write(gallery.join("gallery/fox.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        let old = std::env::var_os("KODE_AVATAR_DIR");
        std::env::set_var("KODE_AVATAR_DIR", &gallery);
        let config = resource(
            &ha,
            "config",
            Some(&json!({"name":" 阿诺 ","avatar":"gallery/fox"})),
        )
        .unwrap();
        if let Some(old) = old {
            std::env::set_var("KODE_AVATAR_DIR", old)
        } else {
            std::env::remove_var("KODE_AVATAR_DIR")
        }
        assert_eq!(config["avatar_image"]["mime"], "image/png", "{config}");
        resource(&ha, "files/SOP.md", Some(&json!({"content":"- verify\n"}))).unwrap();
        resource(&ha, "files/AGENT.md", Some(&json!({"content":"notes"}))).unwrap();
        fs::write(dir.join("reflections/2026-12-20.md"), "report").unwrap();
        fs::write(dir.join("reflections/2026-12-20.json"), "{}").unwrap();
        let rule=kode_relay_protocol::PaDodRule {
            meta: None,
            id: "test".into(),
            task_type: "test".into(),
            rule: "verify".into(),
        };
        let h = ha.clone();
        tokio::task::spawn_blocking(move || ext::pa_proxy::import_owner(&h,&[rule],false,Default::default()))
            .await
            .unwrap()
            .unwrap();
        let pushed = pa_home::request(a.clone(), "POST", "git/sync", json!({}))
            .await
            .unwrap();
        assert!(
            pushed["last_error"].is_null() && pushed["head_sha"].is_string(),
            "{pushed}"
        );
        assert!(load_json(&dir.join("pa.json"))
            .unwrap()
            .get("home_dir")
            .is_none());
        let (b, hb, other) = device("device-b");
        let pulled = pa_home::request(b.clone(), "POST", "git/sync", json!({}))
            .await
            .unwrap();
        assert!(pulled["last_error"].is_null(), "{pulled}");
        let state = pa_local::state(axum::Extension(b.clone())).await.unwrap().0;
        for v in [
            state,
            pa_home::request(b.clone(), "GET", "config", json!({}))
                .await
                .unwrap(),
        ] {
            assert_eq!(v["name"], "阿诺", "{v}");
            assert_eq!(v["avatar"], "gallery/fox");
            assert_eq!(v["avatar_image"], config["avatar_image"]);
            assert_eq!(v["sop_rules_count"], 1);
        }
        assert_eq!(
            ext::pa_proxy::portable_rules(&hb).unwrap()[0].rule,
            "verify"
        );
        for path in [
            "AGENT.md",
            "SOP.md",
            "reflections/2026-12-20.md",
            "reflections/2026-12-20.json",
        ] {
            assert_eq!(
                fs::read(dir.join(path)).unwrap(),
                fs::read(other.join(path)).unwrap()
            );
        }

        let tracked = std::process::Command::new("git")
            .current_dir(&dir)
            .arg("ls-files")
            .output()
            .unwrap();
        let files = String::from_utf8(tracked.stdout).unwrap();
        assert!(
            files.lines().all(allowed) && files.contains("avatars/") && !files.contains(".private")
        );
        resource(&ha, "config", Some(&json!({"name":"A"}))).unwrap();
        let updated = request(&ha, "POST", json!({})).await.unwrap();
        assert!(updated["last_error"].is_null(), "{updated}");
        resource(&hb, "config", Some(&json!({"name":"B"}))).unwrap();
        let conflict = request(&hb, "POST", json!({})).await.unwrap();
        assert!(
            conflict["last_error"]
                .as_str()
                .unwrap()
                .contains("conflict"),
            "{conflict}"
        );
        assert_eq!(resource(&hb, "config", None).unwrap()["name"], "B");
        assert!(fs::read_dir(&other).unwrap().flatten().any(|item| item
            .file_name()
            .to_string_lossy()
            .starts_with(".conflict-git-")));
        let reset = resource(&hb, "config", Some(&json!({"name":"  ","avatar":null}))).unwrap();
        assert_eq!(reset["name"], "Kira");
        assert!(reset["avatar"].is_null());
    }
}
