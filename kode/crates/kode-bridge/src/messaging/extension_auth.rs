//! Check the selected CLI profile's own MCP registry; credentials stay in that CLI.
use super::{
    agent_authority, extension_antigravity, extension_files, extension_targets, extensions, Hub,
};
use anyhow::{bail, Context, Result};
use futures_util::{stream, StreamExt, TryStreamExt};
use kode_core::process::HideConsole;
use serde_json::{json, Value};
use std::{path::Path, process::Stdio, sync::Arc, time::Duration};
use tokio::{process::Command, sync::Mutex, time::timeout};

type Probe = Arc<Mutex<Option<(std::time::Instant, Vec<Value>)>>>;

#[derive(Default)]
pub(super) struct StatusCache {
    entries: parking_lot::Mutex<std::collections::HashMap<[u8; 32], Probe>>,
    login: Mutex<()>,
}

impl StatusCache {
    fn entry(&self, source: &Value, profile: &Value, target: &str, input: &Value) -> Probe {
        use sha2::{Digest, Sha256};
        let key = Sha256::digest(json!([source, profile, target, input["packageKey"]]).to_string()).into();
        let mut entries = self.entries.lock();
        entries.retain(|_, probe| {
            Arc::strong_count(probe) > 1 || probe.try_lock().is_ok_and(|value| {
                value.as_ref().is_some_and(|(time, _)| time.elapsed() < Duration::from_secs(10))
            })
        });
        entries.entry(key).or_default().clone()
    }

    pub(super) fn invalidate(&self) {
        self.entries.lock().clear();
    }
}

static CLAUDE_PROBES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

#[cfg(target_os = "macos")]
fn authorization_url(line: &str) -> Option<url::Url> {
    let url = url::Url::parse(line.trim()).ok()?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    (url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && (url.scheme() == "https" || (url.scheme() == "http" && local)))
        .then_some(url)
}

#[cfg(target_os = "macos")]
async fn claude_browser_login(mut command: Command, seconds: u64) -> Result<String> {
    use tokio::io::{AsyncBufReadExt, BufReader};

    let mut child = command
        .stdout(Stdio::piped())
        .spawn()
        .context("无法启动 Claude Code")?;
    let mut lines =
        BufReader::new(child.stdout.take().context("无法读取 Claude 授权链接")?).lines();
    let mut opened = false;
    let result = timeout(Duration::from_secs(seconds), async {
        while let Some(line) = lines.next_line().await? {
            if !opened {
                if let Some(url) = authorization_url(&line) {
                    let status = Command::new("/usr/bin/open")
                        .arg(url.as_str())
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .kill_on_drop(true)
                        .status()
                        .await
                        .context("无法启动默认浏览器")?;
                    if !status.success() {
                        bail!("系统未能打开 Claude MCP 授权页面，请检查默认浏览器");
                    }
                    opened = true;
                }
            }
        }
        let status = child.wait().await?;
        if !status.success() && !opened {
            bail!("Claude Code 未返回可打开的授权链接（{status}）");
        }
        if !status.success() {
            bail!("Claude MCP 授权未完成（{status}）");
        }
        Ok(String::new())
    })
    .await;
    result.unwrap_or_else(|_| {
        if opened {
            Err(anyhow::anyhow!("等待浏览器授权回调超时，请重新发起授权"))
        } else {
            Err(anyhow::anyhow!("等待 Claude Code 生成授权链接超时"))
        }
    })
}

fn grok_environment(profile: &Value, home: &Path) -> [(String, std::ffi::OsString); 2] {
    let env = &profile["env"];
    kode_core::pty::grok_launch_env(
        env["HOME"].as_str().map(Path::new).unwrap_or(home),
        env["GROK_HOME"].as_str().map(std::ffi::OsStr::new),
        env["GROK_AGENT_HOST_RUNTIME_DIR"].as_str().map(std::ffi::OsStr::new),
    )
}

async fn cli(profile: &Value, args: &[String], seconds: u64, capture: bool) -> Result<String> {
    let exe = profile["executable"].as_str().context("CLI 未配置")?;
    let resolved;
    let mut command = if exe == "grok" {
        let env = &profile["env"];
        let home = env["HOME"]
            .as_str()
            .map(std::path::PathBuf::from)
            .or_else(dirs::home_dir);
        let grok_home = env["GROK_HOME"]
            .as_str()
            .map(std::ffi::OsString::from)
            .or_else(|| std::env::var_os("GROK_HOME"));
        let path = env["PATH"]
            .as_str()
            .map(std::ffi::OsString::from)
            .or_else(|| std::env::var_os("PATH"));
        resolved =
            kode_core::pty::find_grok(home.as_deref(), grok_home.as_deref(), path.as_deref())
                .context("Grok Build 2.x executable not found")?;
        Command::new(&resolved).hide_console()
    } else {
        Command::new(exe).hide_console()
    };
    if is_grok(profile) {
        command.arg("--no-auto-update");
    }
    #[cfg(target_os = "macos")]
    let browser_login = !capture
        && profile["type"] == "claude"
        && Path::new(exe)
            .file_stem()
            .is_some_and(|name| name == "claude")
        && args.windows(2).any(|pair| pair == ["mcp", "login"]);
    for arg in args {
        #[cfg(target_os = "macos")]
        if browser_login && arg == "--" {
            command.arg("--no-browser");
        }
        command.arg(arg);
    }
    command
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if let Some(env) = profile["env"].as_object() {
        command.envs(env.iter().filter_map(|(k, v)| v.as_str().map(|v| (k, v))));
    }
    if is_grok(profile) {
        let home = dirs::home_dir().context("无法确定 Grok home")?;
        command.envs(grok_environment(profile, &home));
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
    command.stdout(if capture {
        Stdio::piped()
    } else {
        Stdio::null()
    });
    // Claude's browser OAuth callback works unattended, but its optional paste prompt
    // rejects non-terminal stdin even when the browser is available.
    #[cfg(unix)]
    let _login_terminal = if !capture && profile["type"] == "claude" {
        let terminal = nix::pty::openpty(None, None).context("无法为 Claude MCP 授权创建终端")?;
        // OwnedFd::try_clone sets CLOEXEC. Keep only the child's stdin inheritable.
        command.stdin(Stdio::from(terminal.slave.try_clone()?));
        Some(terminal.master.try_clone()?)
    } else {
        None
    };
    #[cfg(target_os = "macos")]
    if browser_login {
        return claude_browser_login(command, seconds).await;
    }
    let child = command.spawn().context("无法启动 Agent CLI")?;
    let output = timeout(Duration::from_secs(seconds), child.wait_with_output())
        .await
        .context("MCP 操作超时")??;
    if !output.status.success() {
        bail!("MCP 操作未完成（{}）", output.status);
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn codex_status(row: &Value) -> &'static str {
    if row["enabled"] == false {
        return "manual";
    }
    match row["auth_status"].as_str() {
        Some("not_logged_in") => "login-required",
        Some("o_auth" | "bearer_token") => "authorized",
        Some("unsupported") => "not-required",
        _ => "unknown",
    }
}

fn claude_status(text: &str) -> &'static str {
    let Some(line) = text.lines().find_map(|s| s.trim().strip_prefix("Status:")) else {
        return "unknown";
    };
    let status = line.trim().to_lowercase();
    if status.contains("needs authentication") {
        "login-required"
    } else if matches!(status.as_str(), "✓ connected" | "✔ connected" | "connected") {
        "connected"
    } else {
        "unknown"
    }
}

fn is_grok(profile: &Value) -> bool {
    extension_targets::is_grok_profile(profile)
}

fn grok_mcp_registered(config: &str, list: &[Value], name: &str, url: &str) -> bool {
    let Ok(config) = config.parse::<toml_edit::DocumentMut>() else {
        return false;
    };
    let configured = config
        .get("mcp_servers")
        .and_then(|servers| servers.get(name))
        .and_then(|server| server.get("url"))
        .and_then(|value| value.as_str());
    configured == Some(url)
        && list.iter().filter(|row| row["name"] == name).count() == 1
        && list.iter().any(|row| {
            row["name"] == name
                && row["url"] == url
                && row["scope"] == "user"
                && row["enabled"] == true
        })
}

fn cursor_status(text: &str, name: &str) -> &'static str {
    let state = text.lines().find_map(|s| {
        s.split_once(": ")
            .filter(|(id, _)| *id == name)
            .map(|(_, value)| value)
    });
    match state.and_then(|s| s.split_whitespace().next()) {
        Some("ready") => "connected",
        Some("requires_authentication") => "login-required",
        Some("disabled" | "not") => "manual",
        _ => "unknown",
    }
}

pub(super) async fn execute(hub: &Arc<Hub>, input: &Value) -> Result<Value> {
    let login = input["action"] == "mcp-login";
    let agents = if agent_authority::node(hub)?.is_some() {
        agent_authority::document(hub).await?
    } else {
        hub.store.document("agents")?
    };
    let request = source_and_profile(hub, &agents, input)?;
    if !login {
        // Bound concurrent CLI probes while keeping the order of the effective grants.
        let groups: Vec<Vec<Value>> = stream::iter(request.bots.iter().cloned())
            .map(|bot| request.rows(hub, input, bot, false))
            .buffered(4)
            .try_collect()
            .await?;
        let mut rows = groups.into_iter().flatten().collect::<Vec<_>>();
        strip_endpoints(&mut rows);
        return Ok(json!({"rows":rows}));
    }

    let [bot] = request.bots.as_slice() else {
        bail!("多个伙伴可使用此插件，请指定 botId 后授权");
    };
    let matches_server =
        |row: &Value| row["packageKey"] == input["packageKey"] && row["name"] == input["name"];
    if request.profile["type"] == "antigravity" {
        let rows = request.rows(hub, input, bot.clone(), true).await?;
        let plugin = rows
            .iter()
            .find(|row| matches_server(row) && row["status"] == "interactive")
            .and_then(|row| row["plugin"].as_str())
            .context("未找到 agy 中已启用的 MCP")?;
        let mut interactive = json!({"plugin":plugin});
        if let Some(id) = bot {
            interactive["botId"] = json!(id);
        }
        return Ok(json!({"interactive":interactive}));
    }
    let _lease = hub.extensions.auth_status.login.try_lock().context("另一个 MCP 授权正在进行")?;
    let attempted = request.rows(hub, input, bot.clone(), true).await;
    hub.extensions.auth_status.invalidate();
    let attempted = attempted?;
    // A changed grant must not let a different registry confirm this login.
    let agents = if agent_authority::node(hub)?.is_some() {
        agent_authority::document(hub).await?
    } else {
        hub.store.document("agents")?
    };
    let refreshed = source_and_profile(hub, &agents, input)?;
    if refreshed.bots != request.bots || refreshed.profile != request.profile || refreshed.target != request.target {
        bail!("插件授权范围已变化，请刷新状态后重试");
    }
    let mut rows = refreshed.rows(hub, input, bot.clone(), false).await?;
    let login_completed = attempted.iter().find(|row| matches_server(row) && row["canLogin"] == true)
        .is_some_and(|before| rows.iter().any(|after| matches_server(after)
            && after["canLogin"] == true && after["_endpoint"] == before["_endpoint"]));
    if !login_completed && !rows.iter().any(|row| {
        matches_server(row)
            && matches!(
                row["status"].as_str(),
                Some("connected" | "authorized" | "not-required")
            )
    }) {
        bail!("CLI 尚未确认此 MCP 的授权，请刷新状态或重试");
    }
    strip_endpoints(&mut rows);
    let mut result = json!({"rows":rows});
    if login_completed {
        result["loginCompleted"] = json!(true);
    }
    if input["partial"] == true {
        result["partial"] = json!(true);
    }
    Ok(result)
}

fn strip_endpoints(rows: &mut [Value]) {
    for row in rows {
        if let Some(row) = row.as_object_mut() {
            row.remove("_endpoint");
        }
    }
}

struct McpRequest {
    source: Value,
    profile: Value,
    target: String,
    bots: Vec<Option<String>>,
}

// None denotes the global registry, not an arbitrary bot. Package overrides can
// introduce additional registries even when the source itself is global.
fn registry_bots(source: &Value, input: &Value) -> Result<Vec<Option<String>>> {
    let explicit = input
        .get("botId")
        .map(|v| v.as_str().context("无效的 botId"))
        .transpose()?;
    let key = input
        .get("packageKey")
        .map(|v| v.as_str().context("无效的 packageKey"))
        .transpose()?;
    if input["action"] == "mcp-login" && key.is_none() {
        bail!("请指定要授权的插件");
    }
    let mut bots = vec![];
    let mut add = |id: Option<&str>| {
        if !bots.iter().any(|v: &Option<String>| v.as_deref() == id) {
            bots.push(id.map(str::to_owned));
        }
    };
    for pkg in source["packages"].as_array().into_iter().flatten() {
        let path = pkg["path"].as_str();
        if pkg["enabled"] == false || key.is_some() && path != key {
            continue;
        }
        let policy = extensions::scope::effective(source, path);
        if let Some(id) = explicit {
            if extensions::scope::allowed(policy, Some(id), false) {
                add(Some(id));
            }
        } else if extensions::scope::allowed(policy, None, false) {
            add(None);
        } else if policy["mode"] == "selected" {
            for id in policy["botIds"].as_array().into_iter().flatten() {
                add(Some(id.as_str().context("无效的 botId")?));
            }
        }
    }
    if bots.is_empty() && (explicit.is_some() || key.is_some()) {
        bail!("伙伴未获授权使用此插件");
    }
    Ok(bots)
}

fn source_and_profile(hub: &Hub, agents: &Value, input: &Value) -> Result<McpRequest> {
    let data = extensions::state(hub)?;
    let source = data["sources"]
        .as_array()
        .and_then(|s| s.iter().find(|s| s["id"] == input["id"]))
        .context("来源不存在")?;
    // The desktop exposes its native DSH profile even before any profiles are saved.
    let native_dsh = json!({"id":"builtin-dsh","type":"dsh"});
    let profile = agents["value"]["profiles"]
        .as_array()
        .and_then(|s| s.iter().find(|p| p["id"] == input["profileId"]))
        .or_else(|| (input["profileId"] == "builtin-dsh").then_some(&native_dsh))
        .context("Agent 不存在")?;
    let (target, _) = extension_targets::for_profile(profile).context("Agent 未配置同步目标")?;
    let synced = source.get("syncedTargets").unwrap_or(&source["targets"]);
    if !synced
        .as_array()
        .is_some_and(|s| s.iter().any(|t| t.as_str() == Some(&target)))
    {
        bail!("此来源尚未同步到所选 Agent");
    }
    let bots = registry_bots(source, input)?;
    if bots.iter().any(Option::is_some) {
        let (_, roster) = super::bots::roster(hub)?;
        for id in bots.iter().flatten() {
            if !roster.bots.iter().any(|bot| bot.id == *id) {
                bail!("unknown bot");
            }
        }
    }
    Ok(McpRequest {
        source: source.clone(),
        profile: profile.clone(),
        target,
        bots,
    })
}

impl McpRequest {
    async fn rows(
        &self,
        hub: &Hub,
        input: &Value,
        bot: Option<String>,
        login: bool,
    ) -> Result<Vec<Value>> {
        let profile = &self.profile;
        let mut source = self.source.clone();
        let allowed = |path: Option<&str>| {
            let scope = extensions::scope::effective(&self.source, path);
            extensions::scope::allowed(scope, bot.as_deref(), false)
                && (input.get("botId").is_some() || bot.is_none() || scope["mode"] == "selected")
        };
        if let Some(packages) = source["packages"].as_array_mut() {
            packages.retain(|p| {
                allowed(p["path"].as_str())
                    && (input["action"] == "mcp-login"
                        || input.get("packageKey").is_none()
                        || p["path"] == input["packageKey"])
            });
        }
        for plugins in source["stagedPlugins"].as_object_mut().into_iter().flat_map(|m| m.values_mut()) {
            if let Some(plugins) = plugins.as_array_mut() {
                plugins.retain(|p| allowed(p["packageKey"].as_str()));
            }
        }
        let cache = (!login && input["action"] != "mcp-login")
            .then(|| hub.extensions.auth_status.entry(&source, profile, &self.target, input));
        let mut cached = match &cache {
            Some(entry) => Some(entry.lock().await),
            None => None,
        };
        let existing = cached.as_ref().and_then(|entry| entry.as_ref())
            .filter(|(time, _)| time.elapsed() < Duration::from_secs(10))
            .map(|(_, rows)| rows.clone());
        let mut rows = if let Some(rows) = existing {
            rows
        } else {
            let rows = self.probe(hub, input, source, &allowed, login).await?;
            if let Some(entry) = &mut cached {
                **entry = Some((std::time::Instant::now(), rows.clone()));
            }
            rows
        };
        if let Some(id) = bot {
            for row in &mut rows {
                row["botId"] = json!(id);
            }
        }
        Ok(rows)
    }

    async fn probe(
        &self, hub: &Hub, input: &Value, mut source: Value,
        allowed: &impl Fn(Option<&str>) -> bool, login: bool,
    ) -> Result<Vec<Value>> {
        let profile = &self.profile;
        let kind = profile_kind(profile);
        if kind == "antigravity" {
            let home = hub.extensions.home.clone();
            let profile = profile.clone();
            let target = self.target.clone();
            return tokio::task::spawn_blocking(move || {
                extension_antigravity::mcp_rows(&profile, &home, &target, &source)
            }).await?;
        }
        let mut plugins = source["plugins"][kind].as_array().cloned().unwrap_or_default();
        plugins.extend(source["stagedPlugins"][kind].as_array().into_iter().flatten()
            .filter(|p| allowed(p["packageKey"].as_str())).cloned());
        source["plugins"][kind] = json!(plugins);
        query(hub, &source, profile, input, login).await
    }

}

fn profile_kind(profile: &Value) -> &str {
    let kind = profile["type"].as_str().unwrap_or("");
    if kind == "custom" && profile["protocol"] == "codex" {
        "codex"
    } else {
        kind
    }
}

async fn read_endpoint(path: &str, kind: &str, name: &str) -> Result<Option<String>> {
    let (path, kind, name) = (path.to_owned(), kind.to_owned(), name.to_owned());
    Ok(tokio::task::spawn_blocking(move || extension_files::mcp_endpoint(Path::new(&path), &kind, &name)).await?)
}

async fn query(
    hub: &Hub,
    source: &Value,
    profile: &Value,
    input: &Value,
    login: bool,
) -> Result<Vec<Value>> {
    let kind = profile_kind(profile);
    let release_root = hub
        .extensions
        .root
        .join("sources")
        .join(source["id"].as_str().context("missing source id")?)
        .join("releases")
        .join(source["release"].as_str().context("请先同步此来源")?)
        .join("package");
    let release_root = tokio::task::spawn_blocking(move || release_root.canonicalize()).await??;
    let mut catalog: Option<Vec<Value>> = None;
    let mut cursor_list: Option<String> = None;
    let mut rows = vec![];
    let single = login || (input["action"] == "mcp-login" && input["partial"] == true);
    let mut matched = false;
    let grok = is_grok(profile);
    // Both profiles and individual servers may share the same provider process limit.
    let mut claude_results = std::collections::HashMap::new();
    if matches!(kind, "claude" | "codebuddy") {
        let wrapper = profile["executable"].as_str().and_then(|exe| Path::new(exe).file_stem())
            .is_some_and(|name| name == "tclaude");
        let work = source["packages"].as_array().into_iter().flatten().filter(|pkg| {
            pkg["enabled"] != false && (!single || input["packageKey"] == pkg["path"])
        }).flat_map(|pkg| {
            pkg["mcp"].as_array().into_iter().flatten().filter_map(move |server| {
                let name = server["name"].as_str()?;
                (server["type"] != "stdio" && (!single || input["name"] == name))
                    .then(|| (pkg["path"].as_str().unwrap_or_default().to_owned(), name.to_owned()))
            })
        }).collect::<Vec<_>>();
        let mut probes = stream::iter(work).map(|(key, name)| {
            let release_root = &release_root;
            async move {
                let plugin = source["plugins"][kind].as_array().into_iter().flatten().find(|plugin| {
                    plugin["path"].as_str().is_some_and(|path| Path::new(path) == release_root.join(&key))
                });
                let Some(plugin) = plugin else { return Ok(None); };
                let path = plugin["path"].as_str().context("插件路径缺失")?;
                let args = if wrapper { vec![] } else { vec!["--plugin-dir".into(), path.to_owned()] };
                let identifier = format!("plugin:{}:{name}", plugin["name"].as_str().unwrap_or(""));
                let mut get = args.clone();
                get.extend(["mcp".into(), "get".into(), identifier.clone()]);
                let endpoint = if wrapper { read_endpoint(path, kind, &name).await? } else { None };
                let _permit = CLAUDE_PROBES.acquire().await?;
                let status = cli(profile, &get, 15, true).await.ok().map(|text| {
                    if wrapper {
                        let url = text.lines().find_map(|line| line.trim().strip_prefix("URL:")).map(str::trim);
                        if endpoint.is_none() || url != endpoint.as_deref() {
                            return "manual";
                        }
                    }
                    claude_status(&text)
                }).unwrap_or("unknown");
                Ok::<_, anyhow::Error>(Some(((key, name), (args, identifier, status))))
            }
        }).buffer_unordered(4);
        while let Some(probe) = probes.try_next().await? {
            if let Some((key, result)) = probe {
                claude_results.insert(key, result);
            }
        }
    }
    for pkg in source["packages"].as_array().into_iter().flatten() {
        let key = &pkg["path"];
        if pkg["enabled"] == false || single && input["packageKey"] != *key {
            continue;
        }
        let plugin = source["plugins"][kind]
            .as_array()
            .into_iter()
            .flatten()
            .find(|plugin| {
                key.as_str()
                    .zip(plugin["path"].as_str())
                    .is_some_and(|(key, path)| Path::new(path) == release_root.join(key))
            });
        for server in pkg["mcp"].as_array().into_iter().flatten() {
            let name = server["name"].as_str().context("MCP 名称缺失")?;
            if single && input["name"].as_str() != Some(name) {
                continue;
            }
            let mut args = vec![];
            let mut identifier = name.to_owned();
            let mut status = "manual";
            let mut grok_endpoint = None;
            if server["type"] == "stdio" {
                status = "not-required";
            } else if let Some(plugin) = plugin {
                let path = plugin["path"].as_str().context("插件路径缺失")?;
                if kind == "codex" {
                    status = "unregistered";
                    let entries = match &catalog {
                        Some(items) => items,
                        None => catalog.insert(
                            cli(
                                profile,
                                &["mcp".into(), "list".into(), "--json".into()],
                                15,
                                true,
                            )
                            .await
                            .ok()
                            .and_then(|s| serde_json::from_str(&s).ok())
                            .unwrap_or_default(),
                        ),
                    };
                    let endpoint = read_endpoint(path, kind, name).await?;
                    if let Some(row) = entries.iter().find(|r| {
                        r["name"] == name
                            && endpoint
                                .as_deref()
                                .is_some_and(|url| r["transport"]["url"].as_str() == Some(url))
                    }) {
                        status = codex_status(row);
                    }
                } else if kind == "cursor" && grok {
                    let [(_, dir), _] = grok_environment(profile, &hub.extensions.home);
                    let dir = std::path::PathBuf::from(dir);
                    let endpoint = read_endpoint(path, kind, name).await?;
                    if let (Some(url), Ok(config)) =
                        (endpoint, tokio::fs::read_to_string(dir.join("config.toml")).await)
                    {
                        let entries = match &catalog {
                            Some(items) => items,
                            None => catalog.insert(
                                cli(
                                    profile,
                                    &["mcp".into(), "list".into(), "--json".into()],
                                    25,
                                    true,
                                )
                                .await
                                .ok()
                                .and_then(|text| serde_json::from_str(&text).ok())
                                .unwrap_or_default(),
                            ),
                        };
                        if grok_mcp_registered(&config, entries, name, &url) {
                            // The list identifies the server but carries no OAuth status.
                            status = "unknown";
                            grok_endpoint = Some(url);
                        }
                    }
                } else if kind == "cursor" {
                    let home = profile["env"]["HOME"]
                        .as_str()
                        .map(Path::new)
                        .unwrap_or(&hub.extensions.home);
                    let dir = profile["env"]["CURSOR_CONFIG_DIR"]
                        .as_str()
                        .map(std::path::PathBuf::from)
                        .unwrap_or_else(|| home.join(".cursor"));
                    let config = tokio::fs::read(dir.join("mcp.json")).await
                        .ok()
                        .and_then(|s| serde_json::from_slice::<Value>(&s).ok());
                    let endpoint = read_endpoint(path, kind, name).await?;
                    if endpoint.as_ref().is_some_and(|url| {
                        config
                            .as_ref()
                            .is_some_and(|c| c["mcpServers"][name]["url"].as_str() == Some(url))
                    }) {
                        let list = match &cursor_list {
                            Some(text) => text,
                            None => cursor_list.insert(
                                cli(profile, &["mcp".into(), "list".into()], 25, true)
                                    .await
                                    .unwrap_or_default(),
                            ),
                        };
                        status = cursor_status(list, name);
                    }
                } else if let Some((get_args, id, result)) = claude_results.remove(&(key.as_str().unwrap_or_default().to_owned(), name.to_owned())) {
                    args = get_args;
                    identifier = id;
                    status = result;
                }
            }
            if login {
                matched = true;
                if (status == "login-required" && kind != "codebuddy") || grok_endpoint.is_some() {
                    args.extend(["mcp".into(), "login".into(), "--".into(), identifier]);
                    cli(profile, &args, 120, false).await?;
                } else if !matches!(status, "authorized" | "connected" | "not-required") {
                    bail!("请在该 CLI 内检查 MCP 授权");
                }
            }
            let mut row = json!({"packageKey":key,"name":name,"status":status});
            if let Some(url) = grok_endpoint {
                row["canLogin"] = json!(true);
                row["detail"] = json!("Grok CLI does not report OAuth status. Use the login action to authorize interactively.");
                row["_endpoint"] = json!(url);
            }
            rows.push(row);
        }
    }
    if login && !matched {
        bail!("未找到已启用的 MCP");
    }
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn status_cache_shares_live_probe_and_invalidates() {
        let cache = StatusCache::default();
        let source = json!({"id":"example"});
        let profile = json!({"env":{"CODEX_HOME":"/fixture"}});
        let input = json!({"packageKey":"."});
        let entry = cache.entry(&source, &profile, "directory-fixture", &input);
        let lease = entry.lock().await;
        assert!(Arc::ptr_eq(&entry, &cache.entry(&source, &profile, "directory-fixture", &input)));
        cache.invalidate();
        assert!(!Arc::ptr_eq(&entry, &cache.entry(&source, &profile, "directory-fixture", &input)));
        drop(lease);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cursor_registries_reach_grok_and_legacy_branches() {
        use std::{fs, os::unix::fs::PermissionsExt};
        let root = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "admin-test".into());
        let hub = Hub::open_with_agent_home(
            super::super::Config {
                node_id: "cursor-auth-test".into(),
                database: root.path().join("messages.sqlite"),
                peers: vec![],
            },
            &ctx,
            root.path().join("home"),
        ).unwrap();
        let plugin = hub.extensions.root.join("sources/team/releases/test/package/demo");
        fs::create_dir_all(&plugin).unwrap();
        fs::create_dir(plugin.join(".cursor-plugin")).unwrap();
        fs::write(plugin.join(".cursor-plugin/plugin.json"), r#"{"name":"demo"}"#).unwrap();
        fs::write(plugin.join("mcp.json"), r#"{"mcpServers":{"demo":{"url":"https://example.invalid/mcp"}}}"#).unwrap();
        let plugin = plugin.canonicalize().unwrap();
        let source = json!({"id":"team","release":"test","packages":[{"path":"demo","mcp":[{"name":"demo","type":"http"}]}],"plugins":{"cursor":[{"path":plugin}]}});
        for (name, status, config, script) in [
            ("grok", "unknown", "config.toml", r#"echo '[{"name":"demo","url":"https://example.invalid/mcp","scope":"user","enabled":true}]'"#),
            ("cursor-agent", "connected", "mcp.json", "echo 'demo: ready'"),
        ] {
            let dir = root.path().join(name);
            fs::create_dir(&dir).unwrap();
            let executable = dir.join(name);
            fs::write(&executable, format!("#!/bin/sh\n{script}\n")).unwrap();
            fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
            let contents = if name == "grok" { "[mcp_servers.demo]\nurl = 'https://example.invalid/mcp'" } else { r#"{"mcpServers":{"demo":{"url":"https://example.invalid/mcp"}}}"# };
            fs::write(dir.join(config), contents).unwrap();
            let profile = json!({"type":"cursor","executable":executable,"env":{"GROK_HOME":dir,"CURSOR_CONFIG_DIR":dir}});
            let rows = query(&hub, &source, &profile, &json!({}), false).await.unwrap();
            assert_eq!(rows[0]["status"], status);
            assert_eq!(rows[0]["canLogin"] == true, name == "grok");
        }
    }

    #[test]
    fn grok_mcp_matches_an_enabled_user_endpoint() {
        let config = "[mcp_servers.demo]\nurl = \"https://example.invalid/mcp\"";
        let mut rows = vec![
            json!({"name":"demo","url":"https://example.invalid/mcp","scope":"user","enabled":true}),
        ];
        assert!(grok_mcp_registered(
            config,
            &rows,
            "demo",
            "https://example.invalid/mcp"
        ));
        rows.push(json!({"name":"demo","scope":"project","enabled":true}));
        assert!(!grok_mcp_registered(
            config,
            &rows,
            "demo",
            "https://example.invalid/mcp"
        ));
        rows.pop();
        rows[0]["enabled"] = json!(false);
        assert!(!grok_mcp_registered(
            config,
            &rows,
            "demo",
            "https://example.invalid/mcp"
        ));
    }

    #[test]
    fn shared_profile_uses_effective_package_grants() {
        let source = json!({
            "installScope":{"mode":"selected","botIds":["bot_a","bot_b"]},
            "packageScopes":{
                "extra":{"mode":"selected","botIds":["bot_c","bot_b"]},
                "global":{"mode":"all"},
                "off":{"mode":"selected","botIds":[]}
            },
            "packages":[{"path":"shared"},{"path":"extra"},{"path":"global"},{"path":"off"}]
        });
        let bots = registry_bots(&source, &json!({})).unwrap();
        assert_eq!(
            bots,
            [
                Some("bot_a".into()),
                Some("bot_b".into()),
                Some("bot_c".into()),
                None
            ]
        );
        for input in [
            json!({"botId":"bot_a","packageKey":"extra"}),
            json!({"packageKey":"off"}),
            json!({"botId":false}),
            json!({"action":"mcp-login"}),
        ] {
            assert!(registry_bots(&source, &input).is_err());
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shared_profile_status_and_login_use_the_authorized_bot_registry() {
        use crate::messaging::{bots, Config};
        use std::{fs, os::unix::fs::PermissionsExt};

        let root = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "admin-test".into());
        let hub = Hub::open_with_agent_home(
            Config {
                node_id: "auth-test".into(),
                database: root.path().join("messages.sqlite"),
                peers: vec![],
            },
            &ctx,
            root.path().join("home"),
        )
        .unwrap();
        let add = |name| {
            let bot = serde_json::from_value(json!({"name":name,"backend_key":"claude"})).unwrap();
            bots::change(&hub, bots::Change::Upsert { bot })
                .unwrap()
                .bots
                .pop()
                .unwrap()
                .id
        };
        let a = add("One");
        let b = add("Two");
        let config = root.path().join("original-config");
        fs::create_dir_all(&config).unwrap();
        let executable = root.path().join("mock-cli");
        fs::write(&executable, r#"#!/bin/sh
case "$4" in
  get) if [ -f "$CLAUDE_CONFIG_DIR/connected" ]; then echo 'Status: connected'; else echo 'Status: needs authentication'; fi;;
  login) touch "$CLAUDE_CONFIG_DIR/connected";;
  *) exit 1;;
esac
"#).unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
        let mut agents = hub.store.document("agents").unwrap();
        agents["value"]["profiles"] =
            json!([{"id":"shared","type":"claude","executable":executable,"env":{"CLAUDE_CONFIG_DIR":config}}]);
        hub.store
            .save_document(
                "agents",
                agents["revision"].as_u64().unwrap(),
                agents["value"].take(),
            )
            .unwrap();
        let source = root.path().join("source");
        for key in ["both", "second", "public"] {
            let dir = source.join(key).join(".claude-plugin");
            fs::create_dir_all(&dir).unwrap();
            fs::write(
                dir.join("plugin.json"),
                json!({"name":key,"mcpServers":{
                    "calendar":{"type":"http","url":"https://example.org/calendar"}
                }})
                .to_string(),
            )
            .unwrap();
        }
        let target = extension_targets::for_profile(&json!({
            "type":"claude","env":{"CLAUDE_CONFIG_DIR":config}
        })).unwrap().0;
        hub.extensions
            .change(
                &hub,
                json!({"action":"save-source","source":{
                    "id":"team","kind":"local","location":source,"targets":[target],
                    "packageScopes":{
                        "both":{"mode":"selected","botIds":[a,b]},
                        "second":{"mode":"selected","botIds":[b]}
                    }
                }}),
            )
            .unwrap();
        hub.extensions
            .change(&hub, json!({"action":"sync-source","id":"team"}))
            .unwrap();
        let mut input = json!({"action":"mcp-status","id":"team","profileId":"shared"});
        let result = execute(&hub, &input).await.unwrap();
        let rows = result["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 4, "{rows:?}");
        assert!(rows
            .iter()
            .any(|r| r["packageKey"] == "public" && r.get("botId").is_none()));
        assert!(rows
            .iter()
            .any(|r| r["packageKey"] == "second" && r["botId"] == b));
        for id in [&a, &b] {
            assert!(rows
                .iter()
                .any(|r| r["packageKey"] == "both" && r["botId"] == *id && r["status"] == "login-required"));
        }
        input["packageKey"] = json!("both");
        assert_eq!(
            execute(&hub, &input).await.unwrap()["rows"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        input["action"] = json!("mcp-login");
        input["name"] = json!("calendar");
        input["partial"] = json!(true);
        assert!(execute(&hub, &input)
            .await
            .unwrap_err()
            .to_string()
            .contains("botId"));
        assert!(!config.join("connected").exists());
        input["botId"] = json!(b);
        let result = execute(&hub, &input).await.unwrap();
        assert_eq!(
            result,
            json!({"partial":true,"rows":[
                {"packageKey":"both","name":"calendar","botId":b,"status":"connected"}
            ]})
        );
        assert!(config.join("connected").is_file());
        input["botId"] = json!(a);
        input["packageKey"] = json!("second");
        assert!(execute(&hub, &input).await.is_err());
        input["action"] = json!("mcp-status");
        assert!(execute(&hub, &input).await.is_err());
        input["packageKey"] = json!("both");
        let result = execute(&hub, &input).await.unwrap();
        assert_eq!(result["rows"][0]["status"], "connected");
        assert!(!hub.extensions.home.join(".kode/bots-runtime").exists());
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn browser_login_only_opens_web_urls() {
        assert!(authorization_url("  https://example.org/authorize?state=opaque").is_some());
        for line in [
            "Visit this URL to authorize:",
            "file:///tmp/test",
            "http://example.org",
            "https://user:pass@example.org",
        ] {
            assert!(authorization_url(line).is_none());
        }
    }

    #[test]
    fn auth_requires_explicit_cli_evidence() {
        assert_eq!(
            codex_status(&json!({"auth_status":"not_logged_in"})),
            "login-required"
        );
        assert_eq!(
            codex_status(&json!({"auth_status":"not_logged_in","enabled":false})),
            "manual"
        );
        assert_eq!(
            claude_status("Description: needs authentication"),
            "unknown"
        );
        assert_eq!(
            claude_status("  Status: ⚠ Needs authentication"),
            "login-required"
        );
    }
}
