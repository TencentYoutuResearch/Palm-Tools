//! agy owns the native registry. Kode reconciles only packages it installed.
use super::extension_files;
use anyhow::{bail, Context, Result};
use kode_core::process::HideConsole;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{Read, Seek, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

pub(super) const SKILLS: &str = ".gemini/config/skills";
const PLUGINS: &str = ".gemini/config/plugins";
const MARKER: &str = ".kode-managed-plugin.json";

pub(super) fn manifest(path: &Path) -> Option<&'static str> {
    [
        ".antigravity-plugin/plugin.json",
        "plugin.json",
        ".gemini-plugin/plugin.json",
    ]
    .into_iter()
    .find(|file| path.join(file).is_file())
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
}

// Native manifests win over the same package's Claude manifest. agy performs
// the official Claude conversion, including command and hook translation.
pub(super) fn packages(plugins: &Value) -> Vec<&Value> {
    let native = plugins["antigravity"].as_array().into_iter().flatten();
    let mut packages = native.clone().collect::<Vec<_>>();
    for plugin in plugins["claude"].as_array().into_iter().flatten() {
        if !native.clone().any(|agy| agy["path"] == plugin["path"]) {
            packages.push(plugin);
        }
    }
    packages
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
struct Install {
    target: String,
    home: PathBuf,
    name: String,
    key: String,
}

#[derive(Deserialize)]
struct RegistryRow {
    name: String,
    path: PathBuf,
    enabled: bool,
    #[serde(default)]
    #[serde(rename = "mcpServers")]
    mcp: Vec<String>,
}

fn home(profile: &Value, fallback: &Path) -> PathBuf {
    profile["env"]["HOME"]
        .as_str()
        .map(Path::new)
        .filter(|p| p.is_absolute())
        .unwrap_or(fallback)
        .to_path_buf()
}

fn cli(profile: &Value, home: &Path, args: &[&str]) -> Result<String> {
    use std::ffi::OsStr;

    let executable = profile["executable"].as_str().unwrap_or("agy");
    let configured = profile["env"]["PATH"].as_str().map(OsStr::new);
    let path_ext = std::env::var_os("PATHEXT");
    let found = if Path::new(executable).components().count() > 1 || configured.is_none() {
        crate::backend_probe::which(executable)
    } else {
        configured.and_then(|p| crate::backend_probe::which_in(executable, p, path_ext.as_deref()))
    };
    let executable = found
        .or_else(|| {
            (configured.is_none() && executable == "agy")
                .then(|| {
                    crate::backend_probe::which_in(
                        executable,
                        home.join(".local/bin").as_os_str(),
                        path_ext.as_deref(),
                    )
                })
                .flatten()
        })
        .context("此主机找不到 Antigravity CLI，请先安装 agy 或检查 Agent 的路径")?;
    let mut output = tempfile::tempfile()?;
    let mut command = Command::new(executable).hide_console();
    if let Some(env) = profile["env"].as_object() {
        command.envs(env.iter().filter_map(|(k, v)| v.as_str().map(|v| (k, v))));
    }
    let cwd = tempfile::Builder::new()
        .prefix("kode-agy-plugin-")
        .tempdir()?;
    command
        .args(args)
        .current_dir(cwd.path())
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(output.try_clone()?)
        .env("HOME", home)
        .env("NO_COLOR", "1");
    if cfg!(windows) {
        command.env("USERPROFILE", home);
    }
    for key in [
        "KODE_BRIDGE_TOKEN",
        "KODE_MESSAGING_ADMIN_TOKEN_FILE",
        "KODE_MESSAGING_TOKEN_FILE",
        "KODE_SESSION_ID",
        "KODE_HOOK_SOCK",
    ] {
        command.env_remove(key);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().context("无法启动 agy")?;
    let start = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if start.elapsed() > Duration::from_secs(20) {
            #[cfg(unix)]
            unsafe {
                libc::kill(-(child.id() as i32), libc::SIGKILL);
            }
            let _ = child.kill();
            let _ = child.wait();
            bail!("agy {} 操作超时", args[1]);
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    if !status.success() {
        bail!("agy plugin {} 失败（{status}）", args[1]);
    }
    const MAX_OUTPUT: u64 = 1024 * 1024;
    if output.metadata()?.len() > MAX_OUTPUT {
        bail!("agy 插件列表过大");
    }
    output.rewind()?;
    let mut text = String::new();
    output.take(MAX_OUTPUT).read_to_string(&mut text)?;
    Ok(text)
}

fn registry(profile: &Value, home: &Path) -> Result<Vec<RegistryRow>> {
    let text = cli(profile, home, &["plugin", "list", "--json"])?;
    serde_json::from_str(&text).map_err(|_| anyhow::anyhow!("无法读取 agy 插件列表"))
}

fn expected_dir(install: &Install) -> PathBuf {
    install.home.join(PLUGINS).join(&install.name)
}

fn registered(row: &RegistryRow, install: &Install) -> bool {
    row.name == install.name && same_path(&row.path, &expected_dir(install))
}

fn same_path(left: &Path, right: &Path) -> bool {
    fs::canonicalize(left)
        .ok()
        .zip(fs::canonicalize(right).ok())
        .is_some_and(|(a, b)| a == b)
}

fn marker(source: &str, key: &str, release: &str) -> Value {
    json!({"source":source,"package":key,"release":release})
}

fn ownership(install: &Install, source: &str) -> Option<Value> {
    if !valid_name(&install.name) || !install.home.is_absolute() {
        return None;
    }
    let directory = expected_dir(install);
    if !fs::symlink_metadata(&directory).ok()?.is_dir() {
        return None;
    }
    let path = directory.join(MARKER);
    let info = fs::symlink_metadata(&path).ok()?;
    if !info.is_file() || info.len() > 16 * 1024 {
        return None;
    }
    let owner: Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    (owner["source"] == source && owner["package"] == install.key).then_some(owner)
}

fn stage(path: &Path, stage: &Path, ownership: &Value) -> Result<()> {
    extension_files::copy_tree(path, stage, &mut 0, 0)?;
    // Some compatible Claude manifests list MCPs inline or reference a file
    // other than .mcp.json. The agy installer imports the root Claude MCP file.
    if manifest(path).is_none() {
        if let Some(config) = extension_files::plugin_mcp_config(path, "claude") {
            let mcp = stage.join(".mcp.json");
            match fs::remove_file(&mcp) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
                _ => {}
            }
            fs::write(mcp, serde_json::to_vec(&config)?)?;
        }
    }
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(stage.join(MARKER))?
        .write_all(&serde_json::to_vec(ownership)?)?;
    Ok(())
}

fn install(
    root: &Path,
    profile: &Value,
    dest: &Install,
    src: &Path,
    owner: &Value,
    rows: &[RegistryRow],
) -> Result<bool> {
    let target = expected_dir(dest);
    let source = owner["source"].as_str().unwrap_or_default();
    let previous = ownership(dest, source);
    let same_name = rows.iter().find(|r| r.name == dest.name);
    if (fs::symlink_metadata(&target).is_ok() || same_name.is_some())
        && (previous.is_none() || same_name.is_some_and(|row| !same_path(&row.path, &target)))
    {
        bail!("agy 插件 {} 已由其他来源安装，已保留原插件", dest.name);
    }
    let updated = previous.as_ref() != Some(owner) || same_name.is_none();
    if updated {
        let staging = tempfile::Builder::new()
            .prefix("agy-plugin-")
            .tempdir_in(root)?;
        stage(src, staging.path(), owner)?;
        cli(
            profile,
            &dest.home,
            &[
                "plugin",
                "install",
                staging.path().to_str().context("无效的插件快照路径")?,
            ],
        )?;
        if ownership(dest, source).as_ref() != Some(owner) {
            bail!("agy 未确认安装插件 {}", dest.name);
        }
    }
    let enable = same_name.is_some_and(|row| !row.enabled);
    if enable {
        cli(profile, &dest.home, &["plugin", "enable", &dest.name])?;
    }
    Ok(updated || enable)
}

fn inventory(source: &Value) -> Result<Vec<Install>> {
    match source.get("antigravityInstalls") {
        Some(value) => Ok(serde_json::from_value(value.clone())?),
        None => Ok(vec![]),
    }
}

// Let agy convert Claude manifests as usual, but in a private, release-specific
// HOME. Never register a selected package with the user's installer.
pub(super) fn stage_scoped(root: &Path, source: &mut Value, profiles: &BTreeMap<String, Value>) -> Result<()> {
    let id = source["id"].as_str().context("invalid source")?;
    let release = source["release"].as_str().context("missing release")?;
    let mut ready = vec![];
    for target in source["targets"].as_array().into_iter().flatten().filter_map(Value::as_str) {
        if target != "antigravity" && !profiles.contains_key(target) { continue; }
        let profile = profiles.get(target).unwrap_or(&Value::Null);
        let home = root.join("staging").join(id).join(release).join(target);
        let candidates = packages(&source["stagedPlugins"]);
        if candidates.is_empty() { continue; }
        fs::create_dir_all(&home)?;
        let rows = registry(profile, &home)?;
        for package in candidates {
            let name = package["name"].as_str().filter(|n| valid_name(n)).context("invalid agy plugin")?;
            let key = package["packageKey"].as_str().context("missing package key")?;
            let dest = Install { target: target.into(), home: home.clone(), name: name.into(), key: key.into() };
            let owner = marker(id, key, release);
            install(root, profile, &dest, Path::new(package["path"].as_str().unwrap()), &owner, &rows)?;
            ready.push(json!({"name":name,"path":expected_dir(&dest),"packageKey":key,"target":target}));
        }
    }
    source["stagedAntigravity"] = json!(ready);
    Ok(())
}

pub(super) fn sync(
    root: &Path,
    default_home: &Path,
    source: &mut Value,
    profiles: &BTreeMap<String, Value>,
) -> Result<()> {
    let id = source["id"].as_str().context("invalid source")?.to_owned();
    let release = source["release"]
        .as_str()
        .context("missing release")?
        .to_owned();
    let selected = |key: &str| {
        source["targets"]
            .as_array()
            .is_some_and(|rows| rows.iter().any(|r| r == key))
    };
    let root_package = root
        .join("sources")
        .join(&id)
        .join("releases")
        .join(&release)
        .join("package")
        .canonicalize()?;
    let candidates = packages(&source["plugins"]);
    let prior = inventory(source)?;
    let mut targets = prior
        .iter()
        .map(|row| row.target.clone())
        .collect::<BTreeSet<_>>();
    targets.extend(profiles.keys().filter(|key| selected(key)).cloned());
    if selected("antigravity") {
        targets.insert("antigravity".into());
    }
    let mut statuses = vec![];
    let mut installed = prior.clone();
    let fallback = Value::Null;
    for target in targets {
        let profile = profiles.get(&target).unwrap_or(&fallback);
        let active =
            selected(&target) && (target == "antigravity" || profiles.contains_key(&target));
        let target_home = home(profile, default_home);
        let result = (|| -> Result<&str> {
            let mut wanted = vec![];
            if active {
                let mut names = BTreeSet::new();
                for package in &candidates {
                    let src = Path::new(package["path"].as_str().context("缺少插件路径")?);
                    let key = src
                        .strip_prefix(&root_package)?
                        .to_str()
                        .context("无效的插件路径")?;
                    let key = if key.is_empty() {
                        ".".into()
                    } else {
                        key.replace('\\', "/")
                    };
                    let name = package["name"]
                        .as_str()
                        .filter(|name| valid_name(name))
                        .context("无效的 agy 插件名")?;
                    if !names.insert(name) {
                        bail!("同一来源存在重复的 agy 插件名：{name}");
                    }
                    wanted.push((
                        Install {
                            target: target.clone(),
                            home: target_home.clone(),
                            name: name.into(),
                            key,
                        },
                        src,
                    ));
                }
            }
            for old in prior.iter().filter(|old| old.target == target) {
                if wanted.iter().any(|(dest, _)| dest == old) {
                    continue;
                }
                if ownership(old, &id).is_some() {
                    let disabled = active
                        && old.home == target_home
                        && super::extensions::scope::allowed(super::extensions::scope::effective(source, Some(&old.key)), None, false)
                        && source["packages"].as_array().is_some_and(|rows| {
                            rows.iter()
                                .any(|pkg| pkg["path"] == old.key && pkg["enabled"] == false)
                        });
                    let action = if disabled { "disable" } else { "uninstall" };
                    cli(profile, &old.home, &["plugin", action, &old.name])?;
                    if disabled {
                        continue;
                    }
                }
                installed.retain(|row| row != old);
            }
            if wanted.is_empty() {
                return Ok(if active { "skills-only" } else { "removed" });
            }
            let rows = registry(profile, &target_home)?;
            let mut changed = false;
            for (dest, path) in &wanted {
                let owner = marker(&id, &dest.key, &release);
                let result = install(root, profile, dest, path, &owner, &rows);
                if ownership(dest, &id).is_some() && !installed.contains(dest) {
                    installed.push(dest.clone());
                }
                changed |= result?;
            }
            let rows = if changed {
                registry(profile, &target_home)?
            } else {
                rows
            };
            for (dest, _) in &wanted {
                if !rows.iter().any(|row| registered(row, dest) && row.enabled) {
                    bail!(
                        "agy 未启用插件 {}，请在 /plugin 中完成配置后重试",
                        dest.name
                    );
                }
            }
            Ok("installed")
        })();
        statuses.push((
            target,
            result
                .map(str::to_owned)
                .unwrap_or_else(|err| format!("failed: {err}")),
        ));
    }
    source["antigravityInstalls"] = json!(installed);
    for (target, status) in statuses {
        if status != "removed" {
            source["nativeStatus"][&target] = json!(status);
            if status.starts_with("failed:") && installed.iter().any(|row| row.target == target
                && !super::extensions::scope::allowed(super::extensions::scope::effective(source, Some(&row.key)), None, false)) {
                bail!("{status}");
            }
        }
    }
    Ok(())
}

pub(super) fn remove(source: &mut Value, profiles: &BTreeMap<String, Value>) -> Result<()> {
    let id = source["id"].as_str().context("invalid source")?.to_owned();
    let mut remaining = inventory(source)?;
    while let Some(old) = remaining.last() {
        if ownership(old, &id).is_some() {
            let profile = profiles.get(&old.target).unwrap_or(&Value::Null);
            if let Err(error) = cli(profile, &old.home, &["plugin", "uninstall", &old.name]) {
                source["nativeStatus"][&old.target] = json!(format!("failed: {error}"));
                return Err(error);
            }
        }
        remaining.pop();
        source["antigravityInstalls"] = json!(remaining);
    }
    Ok(())
}

// The CLI's headless registry does not expose OAuth status. Report only what
// it proves, and direct HTTP services to agy's own interactive OAuth panel.
pub(super) fn mcp_rows(
    profile: &Value,
    home_dir: &Path,
    target: &str,
    source: &Value,
) -> Result<Vec<Value>> {
    let id = source["id"].as_str().context("invalid source")?;
    let home = home(profile, home_dir);
    let owned = inventory(source)?
        .into_iter()
        .filter(|row| row.target == target && ownership(row, id).is_some()
            && same_path(&expected_dir(row), &home.join(PLUGINS).join(&row.name)))
        .chain(source["stagedAntigravity"].as_array().into_iter().flatten().filter_map(|p| {
            let name = p["name"].as_str()?;
            if p["target"] != target || !same_path(Path::new(p["path"].as_str()?), &home.join(PLUGINS).join(name)) {
                return None;
            }
            Some(Install { target: target.into(), home: home.clone(), name: name.into(), key: p["packageKey"].as_str()?.into() })
        }))
        .collect::<Vec<_>>();
    if owned.is_empty() {
        return Ok(vec![]);
    }
    let list = registry(profile, &home)?;
    let mut rows = vec![];
    for install in owned {
        let Some(entry) = list
            .iter()
            .find(|row| registered(row, &install) && row.enabled)
        else {
            continue;
        };
        let Some(package) = source["packages"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|pkg| pkg["path"] == install.key && pkg["enabled"] != false)
        else {
            continue;
        };
        for name in &entry.mcp {
            let kind = package["mcp"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|row| row["name"] == *name)
                .and_then(|row| row["type"].as_str());
            if matches!(
                kind,
                Some("http" | "sse" | "streamable-http" | "streamableHttp" | "streamable_http")
            ) {
                rows.push(json!({"packageKey":install.key,"name":name,"status":"interactive","plugin":install.name}));
            } else if kind == Some("stdio") {
                rows.push(json!({"packageKey":install.key,"name":name,"status":"not-required"}));
            }
        }
    }
    Ok(rows)
}
