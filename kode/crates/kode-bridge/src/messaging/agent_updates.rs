//! Inspect and update the installation an Agent profile actually resolves to.
use super::{extension_files, Hub};
use anyhow::{bail, Context, Result};
use futures_util::{stream, StreamExt};
use parking_lot::Mutex;
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

const CACHE_TTL: Duration = Duration::from_secs(300);
const CODEX_OFFICIAL_LATEST_URL: &str = "https://releases.openai.com/codex/channels/latest";
const CODEX_GITHUB_LATEST_URL: &str = "https://api.github.com/repos/openai/codex/releases/latest";

#[derive(Clone, Eq, PartialEq, Hash)]
struct CacheKey {
    command: PathBuf,
    env: Vec<(String, OsString)>,
}

#[derive(Default)]
pub(super) struct AgentUpdates {
    cache: Mutex<HashMap<CacheKey, (Instant, Status)>>,
    update: tokio::sync::Mutex<()>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Status {
    current: Option<Version>,
    latest: Option<Version>,
    can_update: bool,
    update_available: bool,
    issue: Option<&'static str>,
}

impl Status {
    fn unavailable(issue: &'static str) -> Self {
        Self {
            current: None,
            latest: None,
            can_update: false,
            update_available: false,
            issue: Some(issue),
        }
    }
}

#[derive(Deserialize)]
pub(super) struct Request {
    #[serde(default)]
    pub profile_ids: Vec<String>,
    pub refresh: Option<bool>,
    pub update_profile: Option<String>,
}

#[derive(Deserialize)]
struct Profile {
    id: String,
    executable: Option<String>,
    #[serde(default)]
    env: HashMap<String, String>,
}

enum Installer {
    Npm {
        npm: PathBuf,
        prefix: PathBuf,
        package: &'static str,
    },
    Codex,
    Claude,
    Cursor,
    Grok,
    Brew {
        brew: PathBuf,
        kind: &'static str,
        token: &'static str,
    },
}

struct Installation {
    command: PathBuf,
    path: OsString,
    installer: Option<Installer>,
    env: Vec<(String, OsString)>,
}

impl Installation {
    fn cache_key(&self) -> CacheKey {
        CacheKey {
            command: self.command.clone(),
            env: self.env.clone(),
        }
    }
}

fn fallback_cli_dirs_with_prefix(
    home: &Path,
    prefix_override: Option<&std::ffi::OsStr>,
) -> Vec<PathBuf> {
    #[cfg(unix)]
    {
        let mut dirs = Vec::new();
        let prefix = prefix_override
            .and_then(|v| {
                let text = v.to_string_lossy();
                let trimmed = text.trim();
                (!trimmed.is_empty()).then(|| PathBuf::from(trimmed))
            })
            .unwrap_or_else(|| home.join(".local"));
        let prefix_bin = prefix.join("bin");
        let local_bin = home.join(".local/bin");
        dirs.push(prefix_bin.clone());
        if local_bin != prefix_bin {
            dirs.push(local_bin);
        }
        let data_root = if cfg!(target_os = "macos") {
            home.join("Library/Application Support/kode/extensions/data/kode.new-ui")
        } else {
            std::env::var_os("XDG_DATA_HOME")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".local/share"))
                .join("kode/extensions/data/kode.new-ui")
        };
        if let Ok(entries) = fs::read_dir(data_root.join("node-runtime")) {
            let mut versions: Vec<PathBuf> = entries
                .flatten()
                .filter(|entry| entry.file_type().is_ok_and(|ty| ty.is_dir()))
                .map(|entry| entry.path().join("bin"))
                .collect();
            versions.sort();
            versions.reverse();
            dirs.extend(versions);
        }
        dirs.push(data_root.join("node-24/node_modules/node/bin"));
        dirs
    }
    #[cfg(not(unix))]
    {
        let _ = (home, prefix_override);
        Vec::new()
    }
}

fn fallback_cli_dirs(home: &Path) -> Vec<PathBuf> {
    fallback_cli_dirs_with_prefix(home, std::env::var_os("KODE_CLI_PREFIX").as_deref())
}

fn augment_path(base: OsString, home: &Path) -> OsString {
    let mut dirs: Vec<PathBuf> = std::env::split_paths(&base).collect();
    for candidate in fallback_cli_dirs(home) {
        if !dirs.iter().any(|existing| existing == &candidate) {
            dirs.push(candidate);
        }
    }
    std::env::join_paths(dirs).unwrap_or(base)
}

fn find_in_path(name: &Path, path: &OsString) -> Option<PathBuf> {
    let name = name.to_string_lossy();
    let path_ext = std::env::var_os("PATHEXT");
    #[cfg(windows)]
    {
        let has_extension = Path::new(&*name).extension().is_some();
        for dir in std::env::split_paths(path).filter(|dir| dir.is_absolute()) {
            if has_extension {
                let candidate = dir.join(&*name);
                if executable(&candidate) {
                    return Some(candidate);
                }
                continue;
            }
            // npm also installs an extensionless Unix shell script next to
            // `name.cmd`; Windows can only execute its PATHEXT companion.
            let extensions = path_ext
                .as_deref()
                .map(|value| value.to_string_lossy().into_owned())
                .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".to_owned());
            for ext in extensions
                .split(';')
                .map(str::trim)
                .filter(|ext| !ext.is_empty())
            {
                let ext = ext.trim_start_matches('.').to_ascii_lowercase();
                let candidate = dir.join(format!("{name}.{ext}"));
                if executable(&candidate) {
                    return Some(candidate);
                }
            }
        }
        None
    }
    #[cfg(not(windows))]
    {
        std::env::split_paths(path)
            .filter(|dir| dir.is_absolute())
            .find_map(|dir| {
                crate::backend_probe::which_in(&name, dir.as_os_str(), path_ext.as_deref())
            })
    }
}

fn canonical_or_self(path: PathBuf) -> PathBuf {
    fs::canonicalize(&path).unwrap_or(path)
}

fn parse_codex_home_value(raw: &str, home: &Path) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed == "~" {
        return Some(home.to_path_buf());
    }
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        return Some(home.join(rest));
    }
    let path = PathBuf::from(trimmed);
    Some(if path.is_absolute() {
        path
    } else {
        home.join(path)
    })
}

fn resolve_codex_home_with_env(
    profile: &Profile,
    home: &Path,
    inherited: Option<&std::ffi::OsStr>,
) -> PathBuf {
    if let Some(from_profile) = profile
        .env
        .get("CODEX_HOME")
        .and_then(|value| parse_codex_home_value(value, home))
    {
        return from_profile;
    }
    if let Some(from_host) =
        inherited.and_then(|value| parse_codex_home_value(&value.to_string_lossy(), home))
    {
        return from_host;
    }
    home.join(".codex")
}

fn resolve_codex_home(profile: &Profile, home: &Path) -> PathBuf {
    resolve_codex_home_with_env(profile, home, std::env::var_os("CODEX_HOME").as_deref())
}

fn is_local_bin_command(command: &Path, home: &Path, names: &[&str]) -> bool {
    let Some(file_name) = command.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    if !names.contains(&file_name) {
        return false;
    }
    let local_bin = home.join(".local/bin");
    command.parent().is_some_and(|parent| {
        parent == local_bin
            || canonical_or_self(parent.to_path_buf()) == canonical_or_self(local_bin)
    })
}

fn resolve(profile: &Profile, home: &Path) -> Option<Installation> {
    let name = Path::new(profile.executable.as_deref()?);
    let path = match profile.env.get("PATH") {
        Some(explicit) => OsString::from(explicit),
        None => augment_path(std::env::var_os("PATH").unwrap_or_default(), home),
    };
    let command = if name.is_absolute() {
        name.to_owned()
    } else if name == Path::new("grok") {
        let grok_home = profile
            .env
            .get("GROK_HOME")
            .map(OsString::from)
            .or_else(|| std::env::var_os("GROK_HOME"));
        kode_core::pty::find_grok(Some(home), grok_home.as_deref(), Some(&path))?
    } else {
        if name.components().count() != 1 {
            return None;
        }
        find_in_path(name, &path)?
    };
    if !executable(&command) {
        return None;
    }
    let canonical = fs::canonicalize(&command).ok()?;
    let codex_home = resolve_codex_home(profile, home);
    let codex_releases = canonical_or_self(codex_home.join("packages/standalone/releases"));
    let claude_versions = canonical_or_self(home.join(".local/share/claude/versions"));
    let cursor_versions = canonical_or_self(home.join(".local/share/cursor-agent/versions"));
    let grok_home = profile.env.get("GROK_HOME").map(Path::new);
    let client_home = profile.env.get("HOME").map(Path::new).unwrap_or(home);
    let grok = kode_core::pty::is_grok_command_in(&command, None, grok_home, Some(client_home));
    let installer = npm_installation(&command, &canonical, &path)
        .or_else(|| brew_installation(&canonical))
        .or_else(|| {
            if is_local_bin_command(&command, home, &["codex"])
                && canonical.starts_with(&codex_releases)
            {
                Some(Installer::Codex)
            } else if is_local_bin_command(&command, home, &["claude"])
                && canonical.starts_with(&claude_versions)
            {
                Some(Installer::Claude)
            } else if grok
                && kode_core::pty::is_grok_install(&canonical, grok_home, Some(client_home))
            {
                Some(Installer::Grok)
            } else if is_local_bin_command(&command, home, &["agent", "cursor-agent"])
                && canonical.starts_with(&cursor_versions)
            {
                Some(Installer::Cursor)
            } else {
                None
            }
        });
    let mut env: Vec<(String, OsString)> = profile
        .env
        .iter()
        .filter(|(key, _)| !key.eq_ignore_ascii_case("PATH") && *key != "CODEX_HOME")
        .map(|(key, value)| (key.clone(), OsString::from(value)))
        .collect();
    if matches!(installer, Some(Installer::Codex))
        || profile.env.contains_key("CODEX_HOME")
        || std::env::var_os("CODEX_HOME")
            .is_some_and(|value| !value.to_string_lossy().trim().is_empty())
    {
        env.push(("CODEX_HOME".into(), codex_home.into_os_string()));
    }
    if grok {
        for (key, value) in kode_core::pty::grok_launch_env(
            client_home,
            profile.env.get("GROK_HOME").map(std::ffi::OsStr::new),
            profile
                .env
                .get("GROK_AGENT_HOST_RUNTIME_DIR")
                .map(std::ffi::OsStr::new),
        ) {
            env.retain(|(existing, _)| existing != &key);
            env.push((key, value));
        }
    }
    env.sort_by(|a, b| a.0.cmp(&b.0));
    Some(Installation {
        command,
        path,
        installer,
        env,
    })
}

fn executable(path: &Path) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn npm_installation(command: &Path, canonical: &Path, path: &OsString) -> Option<Installer> {
    const PACKAGES: &[&str] = &[
        "@openai/codex",
        "@anthropic-ai/claude-code",
        "@tencent-ai/codebuddy-code",
        "@tencent/tclaude",
        "@tencent/tcodex",
    ];
    let bin = command.parent()?;
    let prefix = fs::canonicalize(bin.parent()?).ok()?;
    if bin.file_name()?.to_str()? != "bin" {
        return None;
    }
    let sibling_npm = bin.join("npm");
    let npm = if executable(&sibling_npm) {
        sibling_npm
    } else {
        find_in_path(Path::new("npm"), path)?
    };
    let root = prefix.join("lib/node_modules");
    let package = PACKAGES
        .iter()
        .copied()
        .find(|name| canonical.starts_with(root.join(name)))?;
    let manifest: Value =
        serde_json::from_slice(&fs::read(root.join(package).join("package.json")).ok()?).ok()?;
    if manifest["name"].as_str()? != package {
        return None;
    }
    Some(Installer::Npm {
        npm,
        prefix,
        package,
    })
}

fn brew_installation(executable: &Path) -> Option<Installer> {
    let root = executable.ancestors().find(|path| {
        matches!(
            path.file_name().and_then(|name| name.to_str()),
            Some("Caskroom" | "Cellar")
        )
    })?;
    let package = executable
        .strip_prefix(root)
        .ok()?
        .components()
        .next()?
        .as_os_str()
        .to_str()?;
    let token = ["codex", "claude-code", "codebuddy-code"]
        .into_iter()
        .find(|token| *token == package)?;
    let kind = if root.ends_with("Caskroom") {
        "--cask"
    } else {
        "--formula"
    };
    let brew = root.parent()?.join("bin/brew");
    if !self::executable(&brew) {
        return None;
    }
    Some(Installer::Brew { brew, kind, token })
}

fn parse_version(output: &str) -> Option<Version> {
    output
        .split(|ch: char| ch.is_whitespace() || matches!(ch, '"' | '(' | ')' | ','))
        .find_map(|word| Version::parse(word.strip_prefix('v').unwrap_or(word)).ok())
}

fn newer(current: &Version, latest: &Version, installer: &Installer) -> bool {
    if matches!(installer, Installer::Cursor) {
        // A Cursor build hash is an identity, not an ordered prerelease number.
        let date = |version: &Version| (version.major, version.minor, version.patch);
        date(latest) > date(current)
            || date(latest) == date(current)
                && (latest.pre != current.pre || latest.build != current.build)
    } else {
        latest.cmp_precedence(current).is_gt()
    }
}

async fn run(
    root: &Path,
    command: &Path,
    args: Vec<String>,
    path: &OsString,
    env: &[(String, OsString)],
    seconds: u64,
) -> Result<String> {
    let root = root.to_owned();
    let command = command.to_owned();
    let path = path.clone();
    let env = env.to_vec();
    tokio::task::spawn_blocking(move || {
        extension_files::run_with_env(
            &root,
            command.to_str().context("invalid executable path")?,
            &args,
            seconds,
            Some(&path),
            &env,
        )
    })
    .await?
}

fn parse_codex_release_version(body: &str) -> Option<Version> {
    let release: Value = serde_json::from_str(body).ok()?;
    let raw = release["tag_name"]
        .as_str()
        .or_else(|| release["version"].as_str())?
        .trim();
    let stripped = raw
        .strip_prefix("rust-v")
        .or_else(|| raw.strip_prefix('v'))
        .unwrap_or(raw);
    Version::parse(stripped).ok()
}

async fn codex_latest_from(urls: &[&str]) -> Option<Version> {
    for &url in urls {
        if let Some(body) = download(url).await {
            if let Some(version) = parse_codex_release_version(&body) {
                return Some(version);
            }
        }
    }
    None
}

impl Installation {
    async fn version(&self, root: &Path) -> Option<Version> {
        let mut path = vec![self.command.parent()?.to_owned()];
        path.extend(std::env::split_paths(&self.path));
        let path = std::env::join_paths(path).ok()?;
        let output = run(
            root,
            &self.command,
            vec!["--version".into()],
            &path,
            &self.env,
            5,
        )
        .await
        .ok()?;
        if matches!(self.installer, Some(Installer::Cursor)) {
            output.split_whitespace().find_map(cursor_build)
        } else {
            parse_version(&output)
        }
    }

    async fn latest(&self, root: &Path, home: &Path, installer: &Installer) -> Option<Version> {
        match installer {
            Installer::Npm { npm, package, .. } => {
                let path = std::env::join_paths(
                    std::iter::once(npm.parent()?.to_owned())
                        .chain(std::env::split_paths(&self.path)),
                )
                .ok()?;
                let output = run(
                    root,
                    npm,
                    vec![
                        "view".into(),
                        format!("{package}@latest"),
                        "version".into(),
                        "--json".into(),
                        "--fetch-retries=0".into(),
                    ],
                    &path,
                    &self.env,
                    12,
                )
                .await
                .ok()?;
                let value = output
                    .lines()
                    .rev()
                    .find_map(|line| serde_json::from_str::<String>(line).ok())?;
                Version::parse(&value).ok()
            }
            Installer::Brew { brew, kind, token } => {
                let output = run(
                    root,
                    brew,
                    vec![
                        "info".into(),
                        "--json=v2".into(),
                        (*kind).into(),
                        (*token).into(),
                    ],
                    &self.path,
                    &self.env,
                    15,
                )
                .await
                .ok()?;
                let info: Value = serde_json::from_str(&output).ok()?;
                let version = if *kind == "--cask" {
                    &info["casks"][0]["version"]
                } else {
                    &info["formulae"][0]["versions"]["stable"]
                };
                Version::parse(version.as_str()?).ok()
            }
            Installer::Codex => {
                codex_latest_from(&[CODEX_OFFICIAL_LATEST_URL, CODEX_GITHUB_LATEST_URL]).await
            }
            Installer::Claude => {
                let settings = fs::read(home.join(".claude/settings.json"))
                    .ok()
                    .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
                let channel = if settings
                    .as_ref()
                    .and_then(|s| s["autoUpdatesChannel"].as_str())
                    == Some("stable")
                {
                    "stable"
                } else {
                    "latest"
                };
                let url = format!("https://downloads.claude.ai/claude-code-releases/{channel}");
                Version::parse(download(&url).await?.trim()).ok()
            }
            Installer::Grok => parse_version(&download("https://x.ai/cli/unified/latest").await?)
                .filter(|version| version.major == 2),
            Installer::Cursor => cursor_version(&download("https://cursor.com/install").await?),
        }
    }

    async fn status(&self, root: &Path, home: &Path) -> Status {
        let Some(current) = self.version(root).await else {
            return Status::unavailable("version");
        };
        let Some(installer) = &self.installer else {
            return Status {
                current: Some(current),
                ..Status::unavailable("manual")
            };
        };
        let latest = self.latest(root, home, installer).await;
        let update_available = latest
            .as_ref()
            .is_some_and(|latest| newer(&current, latest, installer));
        let issue = latest.is_none().then_some("registry");
        Status {
            current: Some(current),
            latest,
            can_update: true,
            update_available,
            issue,
        }
    }

    async fn upgrade(&self, root: &Path, installer: &Installer, version: &Version) -> Result<()> {
        let (command, args) = match installer {
            Installer::Npm {
                npm,
                prefix,
                package,
            } => (
                npm,
                vec![
                    "install".into(),
                    "--global".into(),
                    "--prefix".into(),
                    prefix.to_str().context("invalid npm prefix")?.into(),
                    format!("{package}@{version}"),
                    "--no-audit".into(),
                    "--no-fund".into(),
                ],
            ),
            Installer::Brew { brew, kind, token } => (
                brew,
                vec!["upgrade".into(), (*kind).into(), (*token).into()],
            ),
            Installer::Codex | Installer::Claude | Installer::Cursor | Installer::Grok => {
                (&self.command, vec!["update".into()])
            }
        };
        let path = std::env::join_paths(
            std::iter::once(
                command
                    .parent()
                    .context("missing CLI directory")?
                    .to_owned(),
            )
            .chain(std::env::split_paths(&self.path)),
        )?;
        // Cursor downloads the complete CLI archive; a slow but healthy download can take several minutes.
        let timeout = if matches!(installer, Installer::Cursor | Installer::Grok) {
            3600
        } else {
            180
        };
        run(root, command, args, &path, &self.env, timeout)
            .await
            .map_err(|error| anyhow::anyhow!(upgrade_failure(&format!("{error:#}"))))?;
        Ok(())
    }
}

// Report actionable categories without forwarding installer output (which may contain credentials).
fn upgrade_failure(error: &str) -> &'static str {
    let reason = error.to_ascii_lowercase();
    if ["timed out", "etimedout", "timeout"]
        .iter()
        .any(|s| reason.contains(s))
    {
        "更新超时，请检查下载连接后重试。"
    } else if [
        "permission denied",
        "eacces",
        "eperm",
        "read-only file system",
    ]
    .iter()
    .any(|s| reason.contains(s))
    {
        "更新失败，安装目录缺少写入权限。"
    } else if ["checksum", "integrity", "signature verification"]
        .iter()
        .any(|s| reason.contains(s))
    {
        "更新失败，安装包校验未通过。"
    } else if [
        "curl:",
        "could not resolve",
        "connection refused",
        "econnreset",
        "enotfound",
    ]
    .iter()
    .any(|s| reason.contains(s))
    {
        "更新失败，无法从发布源下载，请检查网络连接。"
    } else if reason.contains("no space left") || reason.contains("enospc") {
        "更新失败，磁盘空间不足。"
    } else {
        "更新失败，请检查安装权限和发布源后重试。"
    }
}

async fn download(url: &str) -> Option<String> {
    let client = reqwest::Client::builder()
        .user_agent("Kode Agent version check")
        .timeout(Duration::from_secs(10))
        .build()
        .ok()?;
    let mut response = client.get(url).send().await.ok()?.error_for_status().ok()?;
    let mut bytes = Vec::new();
    while let Some(part) = response.chunk().await.ok()? {
        if bytes.len() + part.len() > 512 * 1024 {
            return None;
        }
        bytes.extend_from_slice(&part);
    }
    String::from_utf8(bytes).ok()
}

// Cursor uses zero-padded calendar dates, which are not valid semver components.
fn cursor_build(build: &str) -> Option<Version> {
    let (date, hash) = build.split_once('-')?;
    let mut parts = date.split('.');
    let year = parts.next()?;
    let month = parts.next()?.parse::<u8>().ok()?;
    let day = parts.next()?.parse::<u8>().ok()?;
    if year.len() != 4
        || parts.next().is_some()
        || !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hash.is_empty()
        || !hash.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return None;
    }
    // Build metadata accepts numeric hashes with leading zeroes, unlike semver prereleases.
    let mut version = Version::new(year.parse().ok()?, month.into(), day.into());
    if let Ok(pre) = semver::Prerelease::new(hash) {
        version.pre = pre;
    } else {
        version.build = semver::BuildMetadata::new(hash).ok()?;
    }
    Some(version)
}

fn cursor_version(script: &str) -> Option<Version> {
    let prefix = "DOWNLOAD_URL=\"https://downloads.cursor.com/lab/";
    let version = script
        .lines()
        .find_map(|line| line.strip_prefix(prefix))?
        .split('/')
        .next()?;
    cursor_build(version)
}

impl AgentUpdates {
    async fn inspect(
        &self,
        installation: &Installation,
        root: &Path,
        home: &Path,
        force: bool,
    ) -> Status {
        let key = installation.cache_key();
        if !force {
            if let Some((instant, status)) = self.cache.lock().get(&key) {
                if instant.elapsed() < CACHE_TTL {
                    return status.clone();
                }
            }
        }
        let status = installation.status(root, home).await;
        let mut cache = self.cache.lock();
        cache.retain(|_, (time, _)| time.elapsed() < CACHE_TTL);
        cache.insert(key, (Instant::now(), status.clone()));
        status
    }

    pub(super) async fn execute(
        &self,
        hub: &std::sync::Arc<Hub>,
        request: Request,
    ) -> Result<HashMap<String, Status>> {
        if request.profile_ids.len() > 100 {
            bail!("Agent 列表过长");
        }
        let state = super::agent_authority::document(hub).await?;
        let profiles: Vec<Profile> = serde_json::from_value(state["value"]["profiles"].clone())?;
        let home = &hub.extensions.home;
        let root = hub.extensions.root.join("cli-versions");
        if let Some(id) = request.update_profile {
            let _lock = self
                .update
                .try_lock()
                .map_err(|_| anyhow::anyhow!("有 Agent 正在更新，请稍候。"))?;
            let profile = profiles
                .iter()
                .find(|p| p.id == id)
                .context("Agent 配置不存在")?;
            let installation = resolve(profile, home).context("找不到此 Agent 的可执行文件")?;
            let installer = installation
                .installer
                .as_ref()
                .context("请使用此 Agent 的安装工具更新")?;
            let status = self.inspect(&installation, &root, home, true).await;
            let latest = status
                .latest
                .as_ref()
                .context("无法读取此安装渠道的可用版本")?;
            if status.update_available {
                installation.upgrade(&root, installer, latest).await?;
                self.cache.lock().clear();
                let result = resolve(profile, home).context("更新后找不到可执行文件")?;
                let installed = self.inspect(&result, &root, home, true).await;
                if !status
                    .current
                    .as_ref()
                    .zip(installed.current.as_ref())
                    .is_some_and(|(old, new)| newer(old, new, installer))
                {
                    bail!("更新后没有读取到更高的 CLI 版本，请检查安装渠道。");
                }
                return Ok(HashMap::from([(id, installed)]));
            }
            return Ok(HashMap::from([(id, status)]));
        }
        let mut jobs = HashMap::<CacheKey, (Installation, Vec<String>)>::new();
        let mut output = HashMap::new();
        for profile in profiles
            .iter()
            .filter(|p| request.profile_ids.contains(&p.id))
        {
            if profile.executable.is_none() {
                continue;
            }
            if let Some(installation) = resolve(profile, home) {
                jobs.entry(installation.cache_key())
                    .or_insert_with(|| (installation, Vec::new()))
                    .1
                    .push(profile.id.clone());
            } else {
                output.insert(profile.id.clone(), Status::unavailable("missing"));
            }
        }
        let refresh = request.refresh.unwrap_or(false);
        let mut statuses = stream::iter(jobs.into_values().map(|(installation, ids)| {
            let root = &root;
            async move { (self.inspect(&installation, root, home, refresh).await, ids) }
        }))
        .buffer_unordered(6);
        while let Some((installation, ids)) = statuses.next().await {
            for id in ids {
                output.insert(id, installation.clone());
            }
        }
        Ok(output)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_failure_classifies_installer_errors_without_exposing_output() {
        assert!(upgrade_failure("npm EACCES (private registry URL)").contains("权限"));
        assert!(upgrade_failure("curl: (28) connection timed out").contains("超时"));
        assert!(upgrade_failure("curl: (6) Could not resolve host").contains("下载"));
        assert!(upgrade_failure("checksum mismatch").contains("校验"));
        assert!(upgrade_failure("ENOSPC").contains("空间"));
        assert!(!upgrade_failure("private registry URL").contains("private"));
    }

    #[test]
    fn versions_respect_semver_and_cursor_build_dates() {
        let current = parse_version("codex-cli 0.9.12").unwrap();
        let latest = parse_version("\"0.10.1\"").unwrap();
        assert!(newer(&current, &latest, &Installer::Claude));
        assert!(!newer(&latest, &current, &Installer::Claude));
        let current = parse_version("2026.11.21-fffffff").unwrap();
        let latest = cursor_version("DOWNLOAD_URL=\"https://downloads.cursor.com/lab/2026.11.21-aaaaaaa/darwin/arm64/agent-cli-package.tar.gz\"").unwrap();
        assert!(newer(&current, &latest, &Installer::Cursor));
        assert!(cursor_version("download=unrecognized").is_none());
        let previous = cursor_build("2026.09.02-c22c1a3").unwrap();
        assert!(newer(&previous, &latest, &Installer::Cursor));
        assert!(newer(
            &cursor_build("2026.09.02-0000123").unwrap(),
            &previous,
            &Installer::Cursor
        ));
    }

    #[test]
    fn grok_windows_copies_use_the_unified_updater() {
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("bin");
        fs::create_dir(&bin).unwrap();
        for name in ["agent.exe", "grok.exe", "gork.exe", "agent-host.exe"] {
            let command = bin.join(name);
            fs::write(&command, "").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&command, fs::Permissions::from_mode(0o700)).unwrap();
            }
            let profile = Profile {
                id: "grok".into(),
                executable: Some(command.to_string_lossy().into_owned()),
                env: HashMap::from([("GROK_HOME".into(), root.path().to_string_lossy().into_owned())]),
            };
            assert!(matches!(resolve(&profile, root.path()).unwrap().installer, Some(Installer::Grok)));
        }
    }

    #[cfg(unix)]
    #[test]
    fn npm_detection_keeps_the_configured_prefix() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("bin");
        let package = root.path().join("lib/node_modules/@openai/codex");
        let command = bin.join("codex");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(&package).unwrap();
        let target = package.join("codex.js");
        fs::write(&target, "").unwrap();
        fs::write(package.join("package.json"), r#"{"name":"@openai/codex"}"#).unwrap();
        fs::write(bin.join("npm"), "").unwrap();
        for path in [&target, &bin.join("npm")] {
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        symlink(&target, &command).unwrap();
        let installation = resolve(
            &Profile {
                id: "codex".into(),
                executable: Some(command.to_string_lossy().into()),
                env: HashMap::new(),
            },
            root.path(),
        )
        .unwrap();
        assert!(
            matches!(installation.installer, Some(Installer::Npm { prefix, package: "@openai/codex", .. }) if prefix == root.path().canonicalize().unwrap())
        );
        assert!(npm_installation(&command, &bin.join("another-command"), &OsString::new()).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn npm_detection_supports_unified_prefix_with_npm_on_path() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let root = tempfile::tempdir().unwrap();
        let prefix = root.path().join(".local");
        let bin = prefix.join("bin");
        let package = prefix.join("lib/node_modules/@openai/codex");
        let npm_bin = root.path().join("node/bin");
        let command = bin.join("codex");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(&package).unwrap();
        fs::create_dir_all(&npm_bin).unwrap();
        let target = package.join("codex.js");
        let npm = npm_bin.join("npm");
        fs::write(&target, "").unwrap();
        fs::write(&npm, "").unwrap();
        fs::write(package.join("package.json"), r#"{"name":"@openai/codex"}"#).unwrap();
        for path in [&target, &npm] {
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        symlink(&target, &command).unwrap();
        let search_path = std::env::join_paths([&bin, &npm_bin]).unwrap();
        let installation = resolve(
            &Profile {
                id: "codex".into(),
                executable: Some("codex".into()),
                env: HashMap::from([("PATH".into(), search_path.to_string_lossy().into())]),
            },
            root.path(),
        )
        .unwrap();
        assert!(matches!(
            installation.installer,
            Some(Installer::Npm {
                npm: ref found_npm,
                prefix: ref found_prefix,
                package: "@openai/codex",
            }) if found_npm == &npm && found_prefix == &prefix.canonicalize().unwrap()
        ));
    }

    #[cfg(unix)]
    #[test]
    fn fallback_discovers_legacy_kode_node_runtime_cli() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let home = tempfile::tempdir().unwrap();
        let runtime_root = if cfg!(target_os = "macos") {
            home.path()
                .join("Library/Application Support/kode/extensions/data/kode.new-ui/node-runtime/v24.22.3")
        } else {
            home.path()
                .join(".local/share/kode/extensions/data/kode.new-ui/node-runtime/v24.22.3")
        };
        let bin = runtime_root.join("bin");
        let package = runtime_root.join("lib/node_modules/@tencent-ai/codebuddy-code");
        let command = bin.join("codebuddy");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(&package).unwrap();
        let target = package.join("cli.js");
        let npm = bin.join("npm");
        fs::write(&target, "").unwrap();
        fs::write(&npm, "").unwrap();
        fs::write(
            package.join("package.json"),
            r#"{"name":"@tencent-ai/codebuddy-code"}"#,
        )
        .unwrap();
        for path in [&target, &npm] {
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        symlink(&target, &command).unwrap();
        let path = with_env_vars(&[("KODE_CLI_PREFIX", None), ("XDG_DATA_HOME", None)], || {
            augment_path(OsString::from("/nonexistent"), home.path())
        });
        let found = find_in_path(Path::new("codebuddy"), &path).unwrap();
        assert_eq!(found, command);
        let canonical = fs::canonicalize(&found).unwrap();
        assert!(matches!(
            npm_installation(&found, &canonical, &path),
            Some(Installer::Npm {
                package: "@tencent-ai/codebuddy-code",
                ..
            })
        ));
    }

    #[cfg(windows)]
    #[test]
    fn find_in_path_resolves_windows_cmd_shims() {
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("bin");
        fs::create_dir_all(&bin).unwrap();
        let shim = bin.join("tcodex.cmd");
        fs::write(&shim, "@echo off\r\n").unwrap();
        fs::write(bin.join("tcodex"), "#!/bin/sh\n").unwrap();
        let path = std::env::join_paths([&bin]).unwrap();
        assert_eq!(find_in_path(Path::new("tcodex"), &path), Some(shim.clone()));
        let installation = resolve(
            &Profile {
                id: "tcodex".into(),
                executable: Some("tcodex".into()),
                env: HashMap::from([("PATH".into(), path.to_string_lossy().into())]),
            },
            root.path(),
        )
        .unwrap();
        assert_eq!(installation.command, shim);
    }

    #[tokio::test]
    async fn codex_latest_prefers_official_channel_and_falls_back_on_http_failure() {
        use axum::{http::StatusCode, routing::get, Router};
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        assert_eq!(
            parse_codex_release_version(r#"{"tag_name":"rust-v0.180.0"}"#),
            Some(Version::new(0, 180, 0))
        );
        assert_eq!(
            parse_codex_release_version(r#"{"version":"v0.181.2"}"#),
            Some(Version::new(0, 181, 2))
        );
        assert_eq!(parse_codex_release_version(r#"{"tag_name":"invalid"}"#), None);

        let official_hits = Arc::new(AtomicUsize::new(0));
        let github_hits = Arc::new(AtomicUsize::new(0));
        let padded_notes = "x".repeat(60 * 1024);
        let official_payload =
            serde_json::json!({"tag_name": "rust-v0.180.0", "body": padded_notes}).to_string();

        let oh = official_hits.clone();
        let gh = github_hits.clone();
        let app = Router::new()
            .route(
                "/official-ok",
                get(move || {
                    let oh = oh.clone();
                    let body = official_payload.clone();
                    async move {
                        oh.fetch_add(1, Ordering::SeqCst);
                        (StatusCode::OK, body)
                    }
                }),
            )
            .route(
                "/github-403",
                get(move || {
                    let gh = gh.clone();
                    async move {
                        gh.fetch_add(1, Ordering::SeqCst);
                        (StatusCode::FORBIDDEN, r#"{"message":"API rate limit exceeded"}"#)
                    }
                }),
            )
            .route(
                "/official-503",
                get(|| async { (StatusCode::SERVICE_UNAVAILABLE, "unavailable") }),
            )
            .route(
                "/github-ok",
                get(|| async { (StatusCode::OK, r#"{"tag_name":"rust-v0.180.3"}"#) }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        // 1. Official 200 (~60KB) succeeds without hitting GitHub (even if GitHub is 403 rate-limited)
        let primary_ok = codex_latest_from(&[
            &format!("{origin}/official-ok"),
            &format!("{origin}/github-403"),
        ])
        .await;
        assert_eq!(primary_ok, Some(Version::new(0, 180, 0)));
        assert_eq!(official_hits.load(Ordering::SeqCst), 1);
        assert_eq!(github_hits.load(Ordering::SeqCst), 0);

        // 2. GitHub 403 -> falls back to official 200 (and official 503 -> falls back to GitHub 200)
        let fallback_to_official = codex_latest_from(&[
            &format!("{origin}/github-403"),
            &format!("{origin}/official-ok"),
        ])
        .await;
        assert_eq!(fallback_to_official, Some(Version::new(0, 180, 0)));
        assert_eq!(github_hits.load(Ordering::SeqCst), 1);

        let fallback_to_github = codex_latest_from(&[
            &format!("{origin}/official-503"),
            &format!("{origin}/github-ok"),
        ])
        .await;
        assert_eq!(fallback_to_github, Some(Version::new(0, 180, 3)));

        // 3. Both endpoints failing returns None so status reports issue="registry"
        let both_failed = codex_latest_from(&[
            &format!("{origin}/official-503"),
            &format!("{origin}/github-403"),
        ])
        .await;
        assert_eq!(both_failed, None);

        server.abort();
    }

    #[cfg(unix)]
    #[test]
    fn native_codex_claude_and_cursor_layouts_resolve_in_default_home() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let home = tempfile::tempdir().unwrap();
        let local_bin = home.path().join(".local/bin");
        let codex_release = home.path().join(".codex/packages/standalone/releases/0.180.0");
        let claude_version = home.path().join(".local/share/claude/versions");
        let cursor_version = home
            .path()
            .join(".local/share/cursor-agent/versions/2026.12.04-3564be9");
        for dir in [&local_bin, &codex_release, &claude_version, &cursor_version] {
            fs::create_dir_all(dir).unwrap();
        }
        let codex_bin = codex_release.join("codex");
        let claude_bin = claude_version.join("2.1.333");
        let cursor_bin = cursor_version.join("cursor-agent");
        for file in [&codex_bin, &claude_bin, &cursor_bin] {
            fs::write(file, "#!/bin/sh\nexit 0\n").unwrap();
            fs::set_permissions(file, fs::Permissions::from_mode(0o755)).unwrap();
        }
        symlink(&codex_bin, local_bin.join("codex")).unwrap();
        symlink(&claude_bin, local_bin.join("claude")).unwrap();
        symlink(&cursor_bin, local_bin.join("cursor-agent")).unwrap();

        let env = HashMap::from([("PATH".into(), local_bin.to_string_lossy().into_owned())]);
        let (codex, claude, cursor) = with_env_vars(
            &[("CODEX_HOME", None), ("KODE_CLI_PREFIX", None)],
            || {
                let codex = resolve(
                    &Profile {
                        id: "codex".into(),
                        executable: Some("codex".into()),
                        env: env.clone(),
                    },
                    home.path(),
                )
                .unwrap();
                let claude = resolve(
                    &Profile {
                        id: "claude".into(),
                        executable: Some("claude".into()),
                        env: env.clone(),
                    },
                    home.path(),
                )
                .unwrap();
                let cursor = resolve(
                    &Profile {
                        id: "cursor".into(),
                        executable: Some("cursor-agent".into()),
                        env,
                    },
                    home.path(),
                )
                .unwrap();
                (codex, claude, cursor)
            },
        );
        assert!(matches!(codex.installer, Some(Installer::Codex)));
        assert!(matches!(claude.installer, Some(Installer::Claude)));
        assert!(matches!(cursor.installer, Some(Installer::Cursor)));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn custom_codex_home_resolves_native_codex_and_forwards_env_to_subprocesses() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let home = tempfile::tempdir().unwrap();
        let custom_home = tempfile::tempdir().unwrap();
        let work_root = tempfile::tempdir().unwrap();
        let local_bin = home.path().join(".local/bin");
        let release_old = custom_home
            .path()
            .join("packages/standalone/releases/0.179.0");
        let release_new = custom_home
            .path()
            .join("packages/standalone/releases/0.180.0");
        for dir in [&local_bin, &release_old, &release_new] {
            fs::create_dir_all(dir).unwrap();
        }
        let expected_codex_home = custom_home.path().to_string_lossy().into_owned();
        let link_path = local_bin.join("codex");
        let old_bin = release_old.join("codex");
        let new_bin = release_new.join("codex");
        let script = format!(
            "#!/bin/sh\nset -eu\nif [ \"$CODEX_HOME\" != \"{expected}\" ]; then\n  echo \"missing CODEX_HOME: $CODEX_HOME\" >&2\n  exit 2\nfi\nif [ \"$1\" = \"--version\" ]; then\n  echo \"codex-cli 0.179.0\"\n  exit 0\nfi\nif [ \"$1\" = \"update\" ]; then\n  /bin/rm -f \"{link}\"\n  /bin/ln -s \"{new_bin}\" \"{link}\"\n  exit 0\nfi\nexit 1\n",
            expected = expected_codex_home,
            new_bin = new_bin.display(),
            link = link_path.display(),
        );
        let new_script = format!(
            "#!/bin/sh\nif [ \"$CODEX_HOME\" != \"{expected}\" ]; then exit 2; fi\necho \"codex-cli 0.180.0\"\n",
            expected = expected_codex_home,
        );
        fs::write(&old_bin, script).unwrap();
        fs::write(&new_bin, new_script).unwrap();
        fs::set_permissions(&old_bin, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&new_bin, fs::Permissions::from_mode(0o755)).unwrap();
        symlink(&old_bin, &link_path).unwrap();

        // Without matching CODEX_HOME, the custom release directory is treated as manual (None)
        let without_custom = with_env_vars(&[("CODEX_HOME", None)], || {
            resolve(
                &Profile {
                    id: "default-codex".into(),
                    executable: Some("codex".into()),
                    env: HashMap::from([("PATH".into(), local_bin.to_string_lossy().into_owned())]),
                },
                home.path(),
            )
            .unwrap()
        });
        assert!(without_custom.installer.is_none());

        // With CODEX_HOME set on the profile, resolve recognizes Installer::Codex and preserves CODEX_HOME
        let profile = Profile {
            id: "custom-codex".into(),
            executable: Some("codex".into()),
            env: HashMap::from([
                ("PATH".into(), local_bin.to_string_lossy().into_owned()),
                ("CODEX_HOME".into(), expected_codex_home.clone()),
            ]),
        };
        let installation =
            with_env_vars(&[("CODEX_HOME", None)], || resolve(&profile, home.path()).unwrap());
        assert!(matches!(installation.installer, Some(Installer::Codex)));
        assert_eq!(
            installation.version(work_root.path()).await,
            Some(Version::new(0, 179, 0))
        );
        installation
            .upgrade(
                work_root.path(),
                &Installer::Codex,
                &Version::new(0, 180, 0),
            )
            .await
            .unwrap();
        let upgraded =
            with_env_vars(&[("CODEX_HOME", None)], || resolve(&profile, home.path()).unwrap());
        assert!(matches!(upgraded.installer, Some(Installer::Codex)));
        assert_eq!(
            upgraded.version(work_root.path()).await,
            Some(Version::new(0, 180, 0))
        );
    }

    static ENV_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn with_env_vars<R>(vars: &[(&str, Option<&std::ffi::OsStr>)], f: impl FnOnce() -> R) -> R {
        let _guard = ENV_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        struct Restore(Vec<(String, Option<OsString>)>);
        impl Drop for Restore {
            fn drop(&mut self) {
                for (key, prev) in self.0.drain(..) {
                    match prev {
                        Some(val) => std::env::set_var(&key, val),
                        None => std::env::remove_var(&key),
                    }
                }
            }
        }
        let saved: Vec<(String, Option<OsString>)> = vars
            .iter()
            .map(|(k, _)| ((*k).to_owned(), std::env::var_os(k)))
            .collect();
        let _restore = Restore(saved);
        for (key, value) in vars {
            match value {
                Some(val) => std::env::set_var(key, val),
                None => std::env::remove_var(key),
            }
        }
        f()
    }

    #[cfg(unix)]
    #[test]
    fn custom_kode_cli_prefix_still_falls_back_to_user_local_bin() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let home = tempfile::tempdir().unwrap();
        let custom_prefix = tempfile::tempdir().unwrap();
        let prefix_bin = custom_prefix.path().join("bin");
        let local_bin = home.path().join(".local/bin");
        let codex_release = home.path().join(".codex/packages/standalone/releases/0.180.0");
        for dir in [&prefix_bin, &local_bin, &codex_release] {
            fs::create_dir_all(dir).unwrap();
        }
        let codex_bin = codex_release.join("codex");
        fs::write(&codex_bin, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&codex_bin, fs::Permissions::from_mode(0o755)).unwrap();
        symlink(&codex_bin, local_bin.join("codex")).unwrap();

        // Direct helper check: [prefix/bin, ~/.local/bin, ...] without duplicates
        let default_dirs = fallback_cli_dirs_with_prefix(home.path(), None);
        assert_eq!(default_dirs[0], local_bin);
        assert_eq!(
            default_dirs.iter().filter(|d| *d == &local_bin).count(),
            1,
            "default ~/.local prefix does not duplicate ~/.local/bin"
        );
        let custom_dirs =
            fallback_cli_dirs_with_prefix(home.path(), Some(custom_prefix.path().as_os_str()));
        assert_eq!(custom_dirs[0], prefix_bin);
        assert_eq!(custom_dirs[1], local_bin);

        // End-to-end resolve() with GUI PATH missing ~/.local/bin and custom KODE_CLI_PREFIX set
        let empty_gui_dir = home.path().join("gui-only-bin");
        fs::create_dir_all(&empty_gui_dir).unwrap();
        let installation = with_env_vars(
            &[
                ("KODE_CLI_PREFIX", Some(custom_prefix.path().as_os_str())),
                ("PATH", Some(empty_gui_dir.as_os_str())),
                ("CODEX_HOME", None),
            ],
            || {
                resolve(
                    &Profile {
                        id: "builtin-codex".into(),
                        executable: Some("codex".into()),
                        env: HashMap::new(),
                    },
                    home.path(),
                )
                .expect("fallback_cli_dirs must locate ~/.local/bin/codex under custom KODE_CLI_PREFIX")
            },
        );
        assert_eq!(installation.command, local_bin.join("codex"));
        assert!(matches!(installation.installer, Some(Installer::Codex)));
    }

    #[cfg(unix)]
    #[test]
    fn resolve_codex_home_falls_back_to_host_env_expands_tilde_and_follows_dir_symlinks() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let home = tempfile::tempdir().unwrap();
        let real_store = tempfile::tempdir().unwrap();
        let local_bin = home.path().join(".local/bin");
        let release_dir = real_store
            .path()
            .join("packages/standalone/releases/0.180.0");
        fs::create_dir_all(&local_bin).unwrap();
        fs::create_dir_all(&release_dir).unwrap();

        // Create a directory symlink inside home: ~/codex-symlink -> real_store
        let symlinked_codex_home = home.path().join("codex-symlink");
        symlink(real_store.path(), &symlinked_codex_home).unwrap();

        let codex_bin = release_dir.join("codex");
        fs::write(&codex_bin, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&codex_bin, fs::Permissions::from_mode(0o755)).unwrap();
        symlink(&codex_bin, local_bin.join("codex")).unwrap();

        let empty_profile = Profile {
            id: "builtin-codex".into(),
            executable: Some("codex".into()),
            env: HashMap::from([("PATH".into(), local_bin.to_string_lossy().into_owned())]),
        };

        // 1. Tilde expansion + directory symlink via Host CODEX_HOME fallback ("~/codex-symlink")
        let tilde_host = OsString::from("~/codex-symlink");
        assert_eq!(
            resolve_codex_home_with_env(&empty_profile, home.path(), Some(tilde_host.as_os_str())),
            symlinked_codex_home
        );
        let from_host_tilde = with_env_vars(
            &[("CODEX_HOME", Some(tilde_host.as_os_str()))],
            || resolve(&empty_profile, home.path()).unwrap(),
        );
        assert!(
            matches!(from_host_tilde.installer, Some(Installer::Codex)),
            "Host CODEX_HOME=~/codex-symlink (symlinked directory) must resolve as Installer::Codex"
        );
        assert!(from_host_tilde.env.contains(&(
            "CODEX_HOME".into(),
            symlinked_codex_home.clone().into_os_string()
        )));

        // 2. Empty/whitespace profile.env.CODEX_HOME also falls back to Host CODEX_HOME
        let blank_profile = Profile {
            id: "blank-override".into(),
            executable: Some("codex".into()),
            env: HashMap::from([
                ("PATH".into(), local_bin.to_string_lossy().into_owned()),
                ("CODEX_HOME".into(), "   ".into()),
            ]),
        };
        let abs_host = symlinked_codex_home.as_os_str();
        let from_host_abs = with_env_vars(&[("CODEX_HOME", Some(abs_host))], || {
            resolve(&blank_profile, home.path()).unwrap()
        });
        assert!(matches!(from_host_abs.installer, Some(Installer::Codex)));

        // 3. Explicit profile.env.CODEX_HOME takes precedence over Host CODEX_HOME
        let other_dir = home.path().join("unrelated-codex-home");
        let explicit_profile = Profile {
            id: "explicit-override".into(),
            executable: Some("codex".into()),
            env: HashMap::from([
                ("PATH".into(), local_bin.to_string_lossy().into_owned()),
                ("CODEX_HOME".into(), "~/codex-symlink".into()),
            ]),
        };
        let explicit_wins = with_env_vars(&[("CODEX_HOME", Some(other_dir.as_os_str()))], || {
            resolve(&explicit_profile, home.path()).unwrap()
        });
        assert!(matches!(explicit_wins.installer, Some(Installer::Codex)));
    }
}
