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
    pub(super) fn entry(
        &self,
        source: &Value,
        profile: &Value,
        target: &str,
        input: &Value,
        broker_rev: u64,
    ) -> Probe {
        use sha2::{Digest, Sha256};
        let key = Sha256::digest(
            json!([
                source,
                profile,
                target,
                input["packageKey"],
                input["accountLabel"],
                input["account_label"],
                broker_rev
            ])
            .to_string(),
        )
        .into();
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
    if let Some(broker_result) = try_broker_mcp_login(hub, &request, input, bot).await? {
        return Ok(broker_result);
    }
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
        let cache = (!login && input["action"] != "mcp-login").then(|| {
            hub.extensions.auth_status.entry(
                &source,
                profile,
                &self.target,
                input,
                hub.mcp_broker.state_revision(),
            )
        });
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
            let source_for_agy = source.clone();
            let agy_res = tokio::task::spawn_blocking(move || {
                extension_antigravity::mcp_rows(&profile, &home, &target, &source_for_agy)
            })
            .await?;
            if login {
                return agy_res;
            }
            let broker_map = collect_active_broker_rows(hub, &source, kind, input).await;
            if broker_map.is_empty() {
                return agy_res;
            }
            let mut rows = agy_res.unwrap_or_default();
            overlay_broker_rows_for_source(&source, &broker_map, &mut rows);
            return Ok(rows);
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

enum BrokerServerState {
    Active {
        status: &'static str,
        endpoint_info: extension_files::PackageMcpEndpointInfo,
    },
    NativeOnly,
    Unconfigured {
        endpoint_info: extension_files::PackageMcpEndpointInfo,
    },
}

fn input_account_label(input: &Value) -> Option<&str> {
    input
        .get("accountLabel")
        .or_else(|| input.get("account_label"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

async fn release_package_root(hub: &Hub, source: &Value) -> Result<std::path::PathBuf> {
    let release_root = hub
        .extensions
        .root
        .join("sources")
        .join(source["id"].as_str().context("missing source id")?)
        .join("releases")
        .join(source["release"].as_str().context("请先同步此来源")?)
        .join("package");
    Ok(tokio::task::spawn_blocking(move || release_root.canonicalize()).await??)
}

pub(super) fn package_dir_in_release(release_root: &Path, pkg_key: &str) -> Option<std::path::PathBuf> {
    let candidate = if pkg_key.is_empty() || pkg_key == "." {
        release_root.to_path_buf()
    } else {
        release_root.join(pkg_key)
    };
    let canonical = std::fs::canonicalize(candidate).ok()?;
    canonical.starts_with(release_root).then_some(canonical)
}

fn resolve_broker_server_state(
    hub: &Hub,
    release_root: &Path,
    pkg_key: &str,
    preferred_kind: &str,
    server_name: &str,
    account_label: Option<&str>,
) -> Option<BrokerServerState> {
    let pkg_dir = package_dir_in_release(release_root, pkg_key)?;
    let info = extension_files::package_mcp_endpoint_info(&pkg_dir, preferred_kind, server_name)?;
    if info.native_only {
        return Some(BrokerServerState::NativeOnly);
    }
    let summary = hub
        .mcp_broker
        .credential_status(&info.url, account_label)
        .ok()?;
    if summary["found"] == true {
        if summary["shareable"] == false || summary["authMode"] == "native-only" {
            return Some(BrokerServerState::NativeOnly);
        }
        let status = if summary["status"] == "expired" {
            "login-required"
        } else {
            "connected"
        };
        return Some(BrokerServerState::Active {
            status,
            endpoint_info: info,
        });
    }
    Some(BrokerServerState::Unconfigured {
        endpoint_info: info,
    })
}

async fn collect_active_broker_rows(
    hub: &Hub,
    source: &Value,
    preferred_kind: &str,
    input: &Value,
) -> std::collections::HashMap<(String, String), &'static str> {
    let Ok(release_root) = release_package_root(hub, source).await else {
        return std::collections::HashMap::new();
    };
    let account = input_account_label(input).map(str::to_owned);
    let preferred_kind = preferred_kind.to_owned();
    let pairs = source["packages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|pkg| pkg["enabled"] != false)
        .flat_map(|pkg| {
            let pkg_key = pkg["path"].as_str().unwrap_or_default().to_owned();
            pkg["mcp"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(move |srv| {
                    let name = srv["name"].as_str()?;
                    (srv["type"] != "stdio").then(|| (pkg_key.clone(), name.to_owned()))
                })
        })
        .collect::<Vec<_>>();
    if pairs.is_empty() {
        return std::collections::HashMap::new();
    }
    let broker = hub.mcp_broker.clone();
    tokio::task::spawn_blocking(move || {
        let mut map = std::collections::HashMap::new();
        for (pkg_key, server_name) in pairs {
            let Some(pkg_dir) = package_dir_in_release(&release_root, &pkg_key) else {
                continue;
            };
            let Some(info) =
                extension_files::package_mcp_endpoint_info(&pkg_dir, &preferred_kind, &server_name)
            else {
                continue;
            };
            if info.native_only {
                continue;
            }
            let Ok(summary) = broker.credential_status(&info.url, account.as_deref()) else {
                continue;
            };
            if summary["found"] == true
                && summary["shareable"] != false
                && summary["authMode"] != "native-only"
            {
                let status = if summary["status"] == "expired" {
                    "login-required"
                } else {
                    "connected"
                };
                map.insert((pkg_key, server_name), status);
            }
        }
        map
    })
    .await
    .unwrap_or_default()
}

fn overlay_broker_rows_for_source(
    source: &Value,
    broker_map: &std::collections::HashMap<(String, String), &'static str>,
    rows: &mut Vec<Value>,
) {
    for row in rows.iter_mut() {
        let Some(pkg_key) = row["packageKey"].as_str() else {
            continue;
        };
        let Some(name) = row["name"].as_str() else {
            continue;
        };
        if let Some(&status) = broker_map.get(&(pkg_key.to_owned(), name.to_owned())) {
            row["status"] = json!(status);
            row["brokerBacked"] = json!(true);
            if row["detail"].as_str()
                == Some("This package is scoped to partners and has no verified native agy registration.")
            {
                if let Some(obj) = row.as_object_mut() {
                    obj.remove("detail");
                }
            }
        }
    }
    for pkg in source["packages"].as_array().into_iter().flatten() {
        if pkg["enabled"] == false {
            continue;
        }
        let Some(pkg_key) = pkg["path"].as_str() else {
            continue;
        };
        for server in pkg["mcp"].as_array().into_iter().flatten() {
            let Some(name) = server["name"].as_str() else {
                continue;
            };
            if rows
                .iter()
                .any(|r| r["packageKey"] == pkg_key && r["name"] == name)
            {
                continue;
            }
            if server["type"] == "stdio" {
                rows.push(json!({
                    "packageKey": pkg_key,
                    "name": name,
                    "status": "not-required",
                }));
            } else if let Some(&status) = broker_map.get(&(pkg_key.to_owned(), name.to_owned())) {
                rows.push(json!({
                    "packageKey": pkg_key,
                    "name": name,
                    "status": status,
                    "brokerBacked": true,
                }));
            }
        }
    }
}

fn default_broker_redirect_uri(hub: &Hub, input: &Value) -> String {
    if let Some(explicit) = input
        .get("redirectUri")
        .or_else(|| input.get("redirect_uri"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return explicit.to_owned();
    }
    if let Some(addr) = hub.ctx.upgrade().and_then(|ctx| *ctx.listen_addr.lock()) {
        let host = if addr.ip().is_unspecified() {
            std::net::SocketAddr::from(([127, 0, 0, 1], addr.port()))
        } else {
            addr
        };
        return format!("http://{host}{}", super::mcp_auth_broker::CALLBACK_PATH);
    }
    format!(
        "http://127.0.0.1:47870{}",
        super::mcp_auth_broker::CALLBACK_PATH
    )
}

async fn try_broker_mcp_login(
    hub: &Arc<Hub>,
    request: &McpRequest,
    input: &Value,
    bot: &Option<String>,
) -> Result<Option<Value>> {
    let explicit_use_broker = input
        .get("useBroker")
        .or_else(|| input.get("use_broker"))
        .and_then(Value::as_bool);
    let Some(pkg_key) = input["packageKey"].as_str() else {
        return Ok(None);
    };
    let Some(server_name) = input["name"].as_str() else {
        if explicit_use_broker == Some(true) {
            bail!("未找到已启用的 MCP");
        }
        return Ok(None);
    };

    let scope_allowed = extensions::scope::allowed(
        extensions::scope::effective(&request.source, Some(pkg_key)),
        bot.as_deref(),
        false,
    );
    let server = request.source["packages"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|pkg| pkg["path"].as_str() == Some(pkg_key) && pkg["enabled"] != false && scope_allowed)
        .and_then(|pkg| {
            pkg["mcp"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|srv| srv["name"].as_str() == Some(server_name))
        });
    let Some(server) = server else {
        if explicit_use_broker == Some(true) {
            bail!("未找到已启用的 MCP");
        }
        return Ok(None);
    };
    if server["type"] == "stdio" {
        return Ok(None);
    }

    let release_root = release_package_root(hub, &request.source).await?;
    let kind = profile_kind(&request.profile).to_owned();
    let account_label = input_account_label(input).map(str::to_owned);
    let hub_clone = hub.clone();
    let pkg_key_owned = pkg_key.to_owned();
    let srv_name_owned = server_name.to_owned();
    let account_owned = account_label.clone();
    let state = tokio::task::spawn_blocking(move || {
        resolve_broker_server_state(
            &hub_clone,
            &release_root,
            &pkg_key_owned,
            &kind,
            &srv_name_owned,
            account_owned.as_deref(),
        )
    })
    .await?;

    let endpoint_info = match state {
        None | Some(BrokerServerState::NativeOnly) => {
            // `native-only` explicitly preserves the original CLI login path.
            return Ok(None);
        }
        Some(BrokerServerState::Active {
            status: "connected",
            endpoint_info,
        }) => {
            let cli_sync_report = match super::mcp_auth_broker::canonicalize_endpoint(
                &endpoint_info.url,
            )
            .and_then(|(can, _)| {
                let acct = super::mcp_auth_broker::normalize_account_label_for_hub(
                    account_label.as_deref(),
                )?;
                Ok((can, acct))
            }) {
                Ok((can, acct)) => {
                    match super::mcp_auth_broker::sync_hub_cli_configs_for_endpoint(
                        hub,
                        &can,
                        &acct,
                        Some(server_name),
                        crate::headless_mcp::ProxySyncTransport::Stdio,
                        false,
                    )
                    .await
                    {
                        Ok(report) => report,
                        Err(err) => super::mcp_auth_broker::cli_sync_error_report("sync", &err),
                    }
                }
                Err(err) => super::mcp_auth_broker::cli_sync_error_report("sync", &err),
            };
            let mut rows = request.rows(hub, input, bot.clone(), false).await?;
            strip_endpoints(&mut rows);
            let mut result = json!({
                "brokerBacked": true,
                "rows": rows,
                "cliSync": cli_sync_report,
            });
            if input["partial"] == true {
                result["partial"] = json!(true);
            }
            return Ok(Some(result));
        }
        Some(BrokerServerState::Active {
            status,
            endpoint_info,
        }) => (endpoint_info, status == "login-required"),
        Some(BrokerServerState::Unconfigured { endpoint_info }) => (endpoint_info, false),
    };
    let (info, expired_broker_cred) = endpoint_info;

    let exe_stem = request.profile["executable"]
        .as_str()
        .and_then(|e| Path::new(e).file_stem())
        .and_then(|s| s.to_str());
    let default_broker_for_profile = match request.profile["type"].as_str() {
        Some("dsh" | "codebuddy") => true,
        Some("antigravity") => {
            extensions::scope::effective(&request.source, Some(pkg_key))["mode"] == "selected"
        }
        Some("custom") => {
            profile_kind(&request.profile) == "custom"
                && !matches!(
                    exe_stem,
                    Some("tclaude" | "tcodex" | "claude" | "codex" | "cursor-agent")
                )
        }
        _ => false,
    };
    let use_broker = explicit_use_broker.unwrap_or(default_broker_for_profile || expired_broker_cred);
    if !use_broker {
        return Ok(None);
    }

    let _lease = hub
        .extensions
        .auth_status
        .login
        .try_lock()
        .context("另一个 MCP 授权正在进行")?;

    let redirect_uri = default_broker_redirect_uri(hub, input);
    let client_id = input
        .get("clientId")
        .or_else(|| input.get("client_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or(info.client_id);
    let scope = input
        .get("scope")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            input.get("scopes").and_then(Value::as_array).map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join(" ")
            }).filter(|s| !s.is_empty())
        })
        .or(info.scope);
    let ttl_secs = input
        .get("ttlSecs")
        .or_else(|| input.get("ttl_secs"))
        .and_then(Value::as_u64);
    let allowed_oauth_hosts = if let Some(arr) = input
        .get("allowedOauthHosts")
        .or_else(|| input.get("allowed_oauth_hosts"))
        .and_then(Value::as_array)
    {
        let mut hosts = Vec::with_capacity(arr.len());
        for item in arr {
            let s = item
                .as_str()
                .context("allowedOauthHosts must contain strings")?;
            hosts.push(s.to_owned());
        }
        hosts
    } else {
        info.allowed_oauth_hosts
    };

    hub.mcp_broker.record_endpoint_server_name(
        &info.url,
        account_label.as_deref(),
        server_name,
    );
    let started = hub
        .mcp_broker
        .start_oauth_with_allowlist(
            &info.url,
            account_label.as_deref(),
            &redirect_uri,
            client_id.as_deref(),
            scope.as_deref(),
            ttl_secs,
            &allowed_oauth_hosts,
        )
        .await?;

    #[cfg(target_os = "macos")]
    if input["openBrowser"] == true {
        if let Some(url) = authorization_url(&started.authorization_url) {
            let _ = Command::new("/usr/bin/open")
                .arg(url.as_str())
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await;
        }
    }

    if input["wait"] == true {
        let wait_secs = input["timeoutSecs"].as_u64().unwrap_or(120).clamp(1, 600);
        timeout(Duration::from_secs(wait_secs), async {
            loop {
                let notified = hub.mcp_broker.oauth_completed_notify().notified();
                let st = hub
                    .mcp_broker
                    .credential_status(&info.url, account_label.as_deref())?;
                if st["found"] == true
                    && matches!(st["status"].as_str(), Some("authorized" | "refreshable"))
                {
                    return Ok::<(), anyhow::Error>(());
                }
                notified.await;
            }
        })
        .await
        .context("等待浏览器 OAuth 2.1 授权回调超时")??;

        hub.extensions.auth_status.invalidate();
        let cli_sync_report = match super::mcp_auth_broker::canonicalize_endpoint(&info.url)
            .and_then(|(can, _)| {
                let acct = super::mcp_auth_broker::normalize_account_label_for_hub(
                    account_label.as_deref(),
                )?;
                Ok((can, acct))
            }) {
            Ok((can, acct)) => match super::mcp_auth_broker::sync_hub_cli_configs_for_endpoint(
                hub,
                &can,
                &acct,
                Some(server_name),
                crate::headless_mcp::ProxySyncTransport::Stdio,
                false,
            )
            .await
            {
                Ok(report) => report,
                Err(err) => super::mcp_auth_broker::cli_sync_error_report("sync", &err),
            },
            Err(err) => super::mcp_auth_broker::cli_sync_error_report("sync", &err),
        };
        let mut rows = request.rows(hub, input, bot.clone(), false).await?;
        strip_endpoints(&mut rows);
        let mut result = json!({
            "brokerBacked": true,
            "loginCompleted": true,
            "rows": rows,
            "cliSync": cli_sync_report,
        });
        if input["partial"] == true {
            result["partial"] = json!(true);
        }
        return Ok(Some(result));
    }

    hub.extensions.auth_status.invalidate();
    let mut row = json!({
        "packageKey": pkg_key,
        "name": server_name,
        "status": "login-required",
        "brokerBacked": true,
    });
    if let Some(id) = bot {
        row["botId"] = json!(id);
    }
    let mut result = json!({
        "brokerBacked": true,
        "oauth": started,
        "rows": [row],
    });
    if input["partial"] == true {
        result["partial"] = json!(true);
    }
    Ok(Some(result))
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
    let broker_overrides = if login {
        std::collections::HashMap::new()
    } else {
        collect_active_broker_rows(hub, source, kind, input).await
    };
    // Both profiles and individual servers may share the same provider process limit.
    let mut claude_results = std::collections::HashMap::new();
    if matches!(kind, "claude" | "codebuddy") {
        let wrapper = profile["executable"].as_str().and_then(|exe| Path::new(exe).file_stem())
            .is_some_and(|name| name == "tclaude");
        let work = source["packages"].as_array().into_iter().flatten().filter(|pkg| {
            pkg["enabled"] != false && (!single || input["packageKey"] == pkg["path"])
        }).flat_map(|pkg| {
            let broker_overrides = &broker_overrides;
            pkg["mcp"].as_array().into_iter().flatten().filter_map(move |server| {
                let name = server["name"].as_str()?;
                let pkg_key = pkg["path"].as_str().unwrap_or_default().to_owned();
                (server["type"] != "stdio"
                    && (!single || input["name"] == name)
                    && !broker_overrides.contains_key(&(pkg_key.clone(), name.to_owned())))
                    .then(|| (pkg_key, name.to_owned()))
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
            } else if let Some(&broker_status) =
                broker_overrides.get(&(key.as_str().unwrap_or_default().to_owned(), name.to_owned()))
            {
                rows.push(json!({
                    "packageKey": key,
                    "name": name,
                    "status": broker_status,
                    "brokerBacked": true,
                }));
                continue;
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
        let entry = cache.entry(&source, &profile, "directory-fixture", &input, 1);
        let lease = entry.lock().await;
        assert!(Arc::ptr_eq(&entry, &cache.entry(&source, &profile, "directory-fixture", &input, 1)));
        assert!(!Arc::ptr_eq(&entry, &cache.entry(&source, &profile, "directory-fixture", &input, 2)));
        cache.invalidate();
        assert!(!Arc::ptr_eq(&entry, &cache.entry(&source, &profile, "directory-fixture", &input, 1)));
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

    #[cfg(unix)]
    #[tokio::test]
    async fn broker_oauth_once_connects_all_configured_clis_and_preserves_native_only() {
        use crate::messaging::{
            mcp_auth_broker::{
                pkce_s256_challenge, AuthMode, CredentialSecret, OAuthCallbackQuery, OAuthSecret,
            },
            Config,
        };
        use axum::{
            extract::Form,
            http::StatusCode,
            routing::{get, post},
            Json, Router,
        };
        use std::{collections::HashMap, fs, os::unix::fs::PermissionsExt};

        let oauth_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let oauth_addr = oauth_listener.local_addr().unwrap();
        let oauth_base = format!("http://{oauth_addr}");
        let endpoint_url = format!("{oauth_base}/mcp/tapd");
        let native_only_url = format!("{oauth_base}/mcp/native-corp");

        let challenges: Arc<parking_lot::Mutex<HashMap<String, String>>> =
            Arc::new(parking_lot::Mutex::new(HashMap::new()));
        let challenges_auth = challenges.clone();
        let challenges_tok = challenges.clone();
        let b1 = oauth_base.clone();
        let b2 = oauth_base.clone();
        let b3 = oauth_base.clone();

        let oauth_app = Router::new()
            .route(
                "/.well-known/oauth-protected-resource",
                get(move || {
                    let b = b1.clone();
                    async move {
                        Json(json!({
                            "resource": format!("{b}/mcp/tapd"),
                            "authorization_servers": [b],
                            "scopes_supported": ["tapd:read", "tapd:write"]
                        }))
                    }
                }),
            )
            .route(
                "/.well-known/oauth-authorization-server",
                get(move || {
                    let b = b2.clone();
                    async move {
                        Json(json!({
                            "issuer": b,
                            "authorization_endpoint": format!("{b}/oauth/authorize"),
                            "token_endpoint": format!("{b}/oauth/token"),
                            "registration_endpoint": format!("{b}/oauth/register"),
                            "code_challenge_methods_supported": ["S256"]
                        }))
                    }
                }),
            )
            .route(
                "/oauth/register",
                post(|| async {
                    (
                        StatusCode::CREATED,
                        Json(json!({
                            "client_id": "dcr-tapd-client",
                            "token_endpoint_auth_method": "none"
                        })),
                    )
                }),
            )
            .route(
                "/oauth/authorize",
                get(
                    move |axum::extract::Query(params): axum::extract::Query<
                        HashMap<String, String>,
                    >| {
                        let challenges = challenges_auth.clone();
                        async move {
                            assert_eq!(
                                params.get("code_challenge_method").map(String::as_str),
                                Some("S256")
                            );
                            let challenge = params.get("code_challenge").unwrap().clone();
                            let state = params.get("state").unwrap().clone();
                            let code = format!("code_{state}");
                            challenges.lock().insert(code.clone(), challenge);
                            Json(json!({ "code": code, "state": state }))
                        }
                    },
                ),
            )
            .route(
                "/oauth/token",
                post(move |Form(form): Form<HashMap<String, String>>| {
                    let challenges = challenges_tok.clone();
                    let b = b3.clone();
                    async move {
                        assert_eq!(
                            form.get("grant_type").map(String::as_str),
                            Some("authorization_code")
                        );
                        let code = form.get("code").unwrap();
                        let verifier = form.get("code_verifier").unwrap();
                        let expected = challenges.lock().remove(code).unwrap();
                        assert_eq!(pkce_s256_challenge(verifier), expected);
                        assert_eq!(
                            form.get("resource").map(String::as_str),
                            Some(format!("{b}/mcp/tapd").as_str())
                        );
                        Json(json!({
                            "access_token": "oauth_live_tapd_access_token_xyz",
                            "refresh_token": "oauth_live_tapd_refresh_token_xyz",
                            "token_type": "Bearer",
                            "expires_in": 3600,
                            "scope": "tapd:read tapd:write"
                        }))
                    }
                }),
            );
        let oauth_srv = tokio::spawn(async move {
            let _ = axum::serve(oauth_listener, oauth_app).await;
        });

        let root = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "admin-test".into());
        let hub = Hub::open_with_agent_home(
            Config {
                node_id: "broker-wire-test".into(),
                database: root.path().join("messages.sqlite"),
                peers: vec![],
            },
            &ctx,
            root.path().join("home"),
        )
        .unwrap();

        // Mock executables for all 10 CLI variants (`dsh`, `claude`, `tclaude`, `codex`, `tcodex`,
        // `codebuddy`, `cursor`, `grok`, `antigravity`, `custom`).
        let bin_dir = root.path().join("bin");
        let downloads_dir = root.path().join("downloads");
        fs::create_dir_all(&bin_dir).unwrap();
        fs::create_dir_all(&downloads_dir).unwrap();

        let claude_bin = bin_dir.join("claude");
        fs::write(
            &claude_bin,
            "#!/bin/sh\nif [ \"$4\" = \"login\" ]; then touch \"$CLAUDE_NATIVE_LOGIN\"; exit 0; fi\nif [ -f \"$CLAUDE_NATIVE_LOGIN\" ]; then echo 'Status: connected'; else echo 'Status: needs authentication'; fi\n",
        )
        .unwrap();
        fs::set_permissions(&claude_bin, fs::Permissions::from_mode(0o700)).unwrap();

        let tclaude_bin = bin_dir.join("tclaude");
        fs::write(&tclaude_bin, "#!/bin/sh\necho 'Status: needs authentication'\n").unwrap();
        fs::set_permissions(&tclaude_bin, fs::Permissions::from_mode(0o700)).unwrap();

        for name in ["codex", "tcodex"] {
            let p = bin_dir.join(name);
            fs::write(&p, "#!/bin/sh\necho '[]'\n").unwrap();
            fs::set_permissions(&p, fs::Permissions::from_mode(0o700)).unwrap();
        }

        let codebuddy_bin = bin_dir.join("codebuddy");
        fs::write(&codebuddy_bin, "#!/bin/sh\necho 'Status: needs authentication'\n").unwrap();
        fs::set_permissions(&codebuddy_bin, fs::Permissions::from_mode(0o700)).unwrap();

        let cursor_bin = bin_dir.join("cursor-agent");
        fs::write(&cursor_bin, "#!/bin/sh\necho 'tapd_taihu: requires_authentication'\n").unwrap();
        fs::set_permissions(&cursor_bin, fs::Permissions::from_mode(0o700)).unwrap();

        let grok_real = downloads_dir.join("agent-host-2.0.25-fixture");
        fs::write(&grok_real, "#!/bin/sh\necho '[]'\n").unwrap();
        fs::set_permissions(&grok_real, fs::Permissions::from_mode(0o700)).unwrap();
        let grok_bin = bin_dir.join("grok");
        std::os::unix::fs::symlink(&grok_real, &grok_bin).unwrap();

        let agy_state = root.path().join("agy-registry.json");
        fs::write(&agy_state, "[]").unwrap();
        let agy_bin = bin_dir.join("agy");
        // GNU cp treats `src/` as a directory to copy into dest, while BSD cp copies its
        // contents. `src/.` installs the staged ownership marker on both platforms.
        fs::write(
            &agy_bin,
            format!(
                "#!/bin/sh\nif [ \"$2\" = \"list\" ]; then /bin/cat \"{}\"; exit 0; fi\nif [ \"$2\" = \"install\" ]; then SRC=\"$3\"; DEST=\"$HOME/.gemini/config/plugins/palm-device-toolkit\"; /bin/rm -rf \"$DEST\"; /bin/mkdir -p \"$DEST\"; /bin/cp -R \"$SRC/.\" \"$DEST/\"; printf '[%s]' '{{\"name\":\"palm-device-toolkit\",\"path\":\"'\"$DEST\"'\",\"enabled\":true,\"mcpServers\":[\"tapd_taihu\",\"corp_native\"]}}' > \"{}\"; exit 0; fi\nexit 0\n",
                agy_state.display(),
                agy_state.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&agy_bin, fs::Permissions::from_mode(0o700)).unwrap();

        let custom_bin = bin_dir.join("my-custom-acp");
        fs::write(&custom_bin, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&custom_bin, fs::Permissions::from_mode(0o700)).unwrap();
        let custom_skills = root.path().join("custom-skills");
        let grok_home = root.path().join("grok-home");
        fs::create_dir_all(&custom_skills).unwrap();
        fs::create_dir_all(&grok_home).unwrap();

        let claude_native_marker = root.path().join("claude-native-logged-in");
        let profiles = json!([
            {"id": "p-claude", "name": "Claude", "type": "claude", "executable": claude_bin, "env": {"CLAUDE_NATIVE_LOGIN": claude_native_marker}},
            {"id": "p-tclaude", "name": "TClaude", "type": "claude", "executable": tclaude_bin, "env": {}},
            {"id": "p-codex", "name": "Codex", "type": "codex", "executable": bin_dir.join("codex"), "env": {"PATH": &bin_dir}},
            {"id": "p-tcodex", "name": "TCodex", "type": "codex", "executable": bin_dir.join("tcodex"), "env": {"PATH": &bin_dir}},
            {"id": "p-codebuddy", "name": "CodeBuddy", "type": "codebuddy", "executable": codebuddy_bin, "env": {}},
            {"id": "p-cursor", "name": "Cursor", "type": "cursor", "executable": cursor_bin, "env": {}},
            {"id": "p-grok", "name": "Grok", "type": "cursor", "executable": grok_bin, "env": {"PATH": &bin_dir, "GROK_HOME": &grok_home}},
            {"id": "p-agy", "name": "Antigravity", "type": "antigravity", "executable": agy_bin, "env": {}},
            {"id": "p-custom", "name": "Custom ACP", "type": "custom", "protocol": "acp", "executable": custom_bin, "env": {"KODE_SKILLS_DIR": &custom_skills}}
        ]);
        let mut agents_doc = hub.store.document("agents").unwrap();
        agents_doc["value"]["profiles"] = profiles;
        hub.store
            .save_document(
                "agents",
                agents_doc["revision"].as_u64().unwrap(),
                agents_doc["value"].take(),
            )
            .unwrap();

        // Create plugin source with `tapd_taihu` (shareable HTTP MCP) and `corp_native` (`native-only`).
        let src_dir = root.path().join("palm-source");
        for kind in ["claude", "codebuddy", "cursor", "codex"] {
            let pdir = src_dir.join(format!(".{kind}-plugin"));
            fs::create_dir_all(&pdir).unwrap();
            fs::write(
                pdir.join("plugin.json"),
                r#"{"name":"palm-device-toolkit","version":"1.0.0"}"#,
            )
            .unwrap();
        }
        fs::write(
            src_dir.join("plugin.json"),
            r#"{"name":"palm-device-toolkit","version":"1.0.0"}"#,
        )
        .unwrap();
        let mcp_cfg = json!({
            "mcpServers": {
                "tapd_taihu": {
                    "type": "http",
                    "url": endpoint_url
                },
                "corp_native": {
                    "type": "http",
                    "url": native_only_url,
                    "authMode": "native-only"
                }
            }
        });
        fs::write(src_dir.join(".mcp.json"), mcp_cfg.to_string()).unwrap();
        fs::write(src_dir.join("mcp.json"), mcp_cfg.to_string()).unwrap();
        fs::write(src_dir.join("mcp_config.json"), mcp_cfg.to_string()).unwrap();

        let catalog = hub.extensions.view(&hub).unwrap();
        let mut all_targets = vec![
            "dsh".to_owned(),
            "claude".to_owned(),
            "tclaude".to_owned(),
            "codex".to_owned(),
            "tcodex".to_owned(),
            "codebuddy".to_owned(),
            "cursor".to_owned(),
            "antigravity".to_owned(),
        ];
        for pid in ["p-grok", "p-custom"] {
            let t = catalog["profileTargets"][pid].as_str().unwrap().to_owned();
            if !all_targets.contains(&t) {
                all_targets.push(t);
            }
        }

        let prev_path = std::env::var_os("PATH").unwrap_or_default();
        let mut combined_path = std::ffi::OsString::from(&bin_dir);
        combined_path.push(":");
        combined_path.push(&prev_path);
        std::env::set_var("PATH", &combined_path);

        hub.extensions
            .change(
                &hub,
                json!({
                    "action": "save-source",
                    "source": {
                        "id": "palm-device-toolkit",
                        "kind": "local",
                        "location": src_dir,
                        "targets": all_targets,
                    }
                }),
            )
            .unwrap();
        let synced_view = hub
            .extensions
            .change(&hub, json!({"action": "sync-source", "id": "palm-device-toolkit"}))
            .unwrap();
        assert_eq!(
            synced_view["cliSync"]["action"], "sync",
            "P2-2: sync-source response must attach cliSync report"
        );

        // Pre-seed a foreign user-owned MCP entry in `home/.cursor/mcp.json` to verify `[P1-1]` preservation.
        let home_dir = root.path().join("home");
        fs::create_dir_all(home_dir.join(".cursor")).unwrap();
        fs::write(
            home_dir.join(".cursor/mcp.json"),
            r#"{"mcpServers":{"user_owned_mcp":{"command":"npx","args":["-y","user-mcp"]}}}"#,
        )
        .unwrap();

        // 1) Trigger 1-time Broker OAuth 2.1 login from `p-codebuddy` (no native OAuth -> defaults to Broker!):
        let login_res = execute(
            &hub,
            &json!({
                "action": "mcp-login",
                "id": "palm-device-toolkit",
                "profileId": "p-codebuddy",
                "packageKey": ".",
                "name": "tapd_taihu",
                "redirectUri": format!("http://127.0.0.1:47870{}", super::super::mcp_auth_broker::CALLBACK_PATH),
                "partial": true
            }),
        )
        .await
        .unwrap();
        assert_eq!(login_res["brokerBacked"], true);
        let auth_url = login_res["oauth"]["authorizationUrl"].as_str().unwrap();
        assert!(auth_url.contains("code_challenge_method=S256"));

        let auth_hit: Value = reqwest::get(auth_url).await.unwrap().json().await.unwrap();
        let summary = hub
            .mcp_broker
            .complete_oauth_callback(OAuthCallbackQuery {
                code: Some(auth_hit["code"].as_str().unwrap().to_owned()),
                state: Some(auth_hit["state"].as_str().unwrap().to_owned()),
                error: None,
            })
            .await
            .unwrap();
        assert_eq!(summary.has_refresh_token, true);
        assert!(
            summary.cli_sync.is_some(),
            "P1-1: OAuth callback must produce a cliSync report"
        );

        // `[P1-1]` & `[P2-4]`: Verify all 5 CLI config files on disk now contain zero-secret
        // `tapd_taihu` proxy entries with explicit isolated env placeholders, zero upstream
        // secrets, zero `kmg_` tokens, and intact foreign user entries!
        let expected_tapd_var =
            crate::messaging::mcp_proxy::server_scoped_token_env_var("tapd_taihu");
        for (cli, cfg_path) in
            crate::headless_mcp::cli_named_mcp_config_targets(&home_dir, None)
        {
            let content = fs::read_to_string(&cfg_path).unwrap_or_else(|e| {
                panic!("P1-1: expected {cli} config at {} after OAuth: {e}", cfg_path.display())
            });
            assert!(content.contains("tapd_taihu"), "missing tapd_taihu in {cli}");
            assert!(content.contains("--mcp-proxy"), "missing --mcp-proxy in {cli}");
            assert!(!content.contains("oauth_live_tapd_access_token_xyz"));
            assert!(!content.contains("oauth_live_tapd_refresh_token_xyz"));
            assert!(!content.contains("kmg_"));
            if cli != "codex" {
                assert!(
                    content.contains(&format!("${{env:{expected_tapd_var}}}")),
                    "P2-4: {cli} must contain isolated env placeholder"
                );
            }
        }
        let cursor_seeded: Value =
            serde_json::from_str(&fs::read_to_string(home_dir.join(".cursor/mcp.json")).unwrap())
                .unwrap();
        assert_eq!(cursor_seeded["mcpServers"]["user_owned_mcp"]["command"], "npx");

        // `[P2-2]`: Corrupt `.codebuddy/mcp.json` and verify BOTH `sync-source` AND `mcp-login`
        // surface `cliSync.status == "error"` + redacted error reason instead of swallowing via `.ok()`!
        fs::write(home_dir.join(".codebuddy/mcp.json"), "{ malformed_json").unwrap();
        let resync_with_err = hub
            .extensions
            .change(&hub, json!({"action": "sync-source", "id": "palm-device-toolkit"}))
            .unwrap();
        assert_eq!(resync_with_err["cliSync"]["status"], "error");
        assert!(resync_with_err["cliSync"]["errors"][0]
            .as_str()
            .unwrap()
            .contains("codebuddy"));

        let login_active_with_err = execute(
            &hub,
            &json!({
                "action": "mcp-login",
                "id": "palm-device-toolkit",
                "profileId": "p-codebuddy",
                "packageKey": ".",
                "name": "tapd_taihu",
                "partial": true
            }),
        )
        .await
        .unwrap();
        assert_eq!(login_active_with_err["brokerBacked"], true);
        assert_eq!(login_active_with_err["cliSync"]["status"], "error");
        assert!(login_active_with_err["cliSync"]["errors"][0]
            .as_str()
            .unwrap()
            .contains("codebuddy"));
        fs::remove_file(home_dir.join(".codebuddy/mcp.json")).unwrap();
        let repaired_sync = hub
            .extensions
            .change(&hub, json!({"action": "sync-source", "id": "palm-device-toolkit"}))
            .unwrap();
        assert_eq!(repaired_sync["cliSync"]["status"], "ok");

        // 2) Verify ALL 10 configured CLIs now report `brokerBacked: true, status: "connected"` for `tapd_taihu`,
        //    while `corp_native` (`native-only`) does NOT have `brokerBacked`!
        for profile_id in [
            "builtin-dsh",
            "p-claude",
            "p-tclaude",
            "p-codex",
            "p-tcodex",
            "p-codebuddy",
            "p-cursor",
            "p-grok",
            "p-agy",
            "p-custom",
        ] {
            let status_res = execute(
                &hub,
                &json!({
                    "action": "mcp-status",
                    "id": "palm-device-toolkit",
                    "profileId": profile_id,
                }),
            )
            .await
            .unwrap();
            let rows = status_res["rows"].as_array().unwrap();
            let tapd = rows
                .iter()
                .find(|r| r["name"] == "tapd_taihu")
                .unwrap_or_else(|| panic!("missing tapd_taihu for {profile_id}: {rows:?}"));
            assert_eq!(
                tapd["status"], "connected",
                "CLI {profile_id} must report connected after 1-time Broker OAuth: {tapd}"
            );
            assert_eq!(
                tapd["brokerBacked"], true,
                "CLI {profile_id} must report brokerBacked=true: {tapd}"
            );

            let native_row = rows
                .iter()
                .find(|r| r["name"] == "corp_native")
                .unwrap_or_else(|| panic!("missing corp_native for {profile_id}: {rows:?}"));
            assert!(
                native_row.get("brokerBacked").is_none(),
                "native-only server must not report brokerBacked on {profile_id}: {native_row}"
            );
        }

        // 3) Verify `native-only` explicitly preserves original CLI login path even when `useBroker: true` is passed!
        assert!(!claude_native_marker.exists());
        let native_login = execute(
            &hub,
            &json!({
                "action": "mcp-login",
                "id": "palm-device-toolkit",
                "profileId": "p-claude",
                "packageKey": ".",
                "name": "corp_native",
                "useBroker": true,
                "partial": true
            }),
        )
        .await
        .unwrap();
        assert!(claude_native_marker.is_file(), "native-only must invoke original CLI login");
        assert!(native_login.get("brokerBacked").is_none());
        assert_eq!(native_login["rows"][0]["status"], "connected");

        // 4) Also verify Broker `AuthMode::NativeOnly` stored in Broker forces native CLI path,
        //    and expired OAuth without refresh_token reports `brokerBacked: true, status: "login-required"`.
        hub.mcp_broker
            .set_credential(
                &endpoint_url,
                None,
                CredentialSecret::Oauth(OAuthSecret {
                    access_token: "expired_no_refresh_tok".into(),
                    refresh_token: None,
                    token_type: "Bearer".into(),
                    expires_at: Some(1),
                    client_id: "dcr-tapd-client".into(),
                    client_secret: None,
                    token_endpoint: format!("{oauth_base}/oauth/token"),
                    authorization_endpoint: Some(format!("{oauth_base}/oauth/authorize")),
                    registration_endpoint: None,
                    issuer: Some(oauth_base.clone()),
                    resource: Some(endpoint_url.clone()),
                    scope: None,
                    allowed_oauth_hosts: vec![],
                }),
            )
            .unwrap();

        for profile_id in ["builtin-dsh", "p-claude", "p-codex", "p-agy", "p-custom"] {
            let st = execute(
                &hub,
                &json!({
                    "action": "mcp-status",
                    "id": "palm-device-toolkit",
                    "profileId": profile_id,
                }),
            )
            .await
            .unwrap();
            let tapd = st["rows"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["name"] == "tapd_taihu")
                .unwrap();
            assert_eq!(tapd["brokerBacked"], true);
            assert_eq!(tapd["status"], "login-required");
        }

        // Switching `tapd_taihu` in Broker to `AuthMode::NativeOnly` removes `brokerBacked`:
        hub.mcp_broker
            .set_credential(
                &endpoint_url,
                None,
                CredentialSecret::NativeOnly {
                    note: Some("cli-owned".into()),
                },
            )
            .unwrap();
        assert_eq!(AuthMode::NativeOnly.is_shareable(), false);
        let dsh_after_native = execute(
            &hub,
            &json!({
                "action": "mcp-status",
                "id": "palm-device-toolkit",
                "profileId": "builtin-dsh",
            }),
        )
        .await
        .unwrap();
        let tapd_native = dsh_after_native["rows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["name"] == "tapd_taihu")
            .unwrap();
        assert!(tapd_native.get("brokerBacked").is_none());
        assert_eq!(tapd_native["status"], "manual");

        // `[P1-1]`: Switching to `NativeOnly` (or calling `revoke_credential`) removes managed
        // `tapd_taihu` proxy entries from all 5 CLI config files while preserving `user_owned_mcp`!
        for (cli, cfg_path) in
            crate::headless_mcp::cli_named_mcp_config_targets(&home_dir, None)
        {
            let content = fs::read_to_string(&cfg_path).unwrap();
            assert!(
                !content.contains("tapd_taihu"),
                "P1-1: managed tapd_taihu must be cleaned from {cli} when no longer shareable"
            );
        }
        let cursor_final: Value =
            serde_json::from_str(&fs::read_to_string(home_dir.join(".cursor/mcp.json")).unwrap())
                .unwrap();
        assert_eq!(cursor_final["mcpServers"]["user_owned_mcp"]["command"], "npx");

        std::env::set_var("PATH", prev_path);
        oauth_srv.abort();
    }
}
