mod bots;
mod sessions;

use std::{io::IsTerminal, net::SocketAddr, time::Duration};

use anyhow::{anyhow, Result};
use clap::{Parser, Subcommand, ValueEnum};
use kode_bridge::cloud_sync::CloudSyncManager;
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

#[derive(Parser)]
#[command(name = "kode", version)]
struct Cli {
    /// Local Kode host URL for management and session commands.
    #[arg(long, global = true)]
    host: Option<String>,
    /// Target node ID or display name for session commands.
    #[arg(long, global = true)]
    node: Option<String>,
    /// Reach a bridge over SSH using KODE_TOKEN as its bearer token.
    #[arg(long, global = true, conflicts_with = "host")]
    ssh: Option<String>,
    #[arg(long, global = true, default_value_t = 22)]
    ssh_port: u16,
    /// Remote bridge port: 47870 for `kode headless` (default), 9870 for a GUI-deployed bridge.
    #[arg(long, global = true, default_value_t = 47870)]
    remote_port: u16,
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Run the standalone sync server.
    #[command(name = "sync-server")]
    SyncServer {
        #[arg(long)]
        bind: Option<SocketAddr>,
        #[arg(long)]
        database: Option<std::path::PathBuf>,
        #[arg(long)]
        public_url: Option<String>,
    },
    /// Run the shell-agnostic desktop engine on a private loopback origin.
    #[cfg(feature = "desktop-engine")]
    DesktopEngine {
        /// Publish a private connection document for an independently managed daemon.
        #[arg(long, required_unless_present = "stdio_ready", conflicts_with = "stdio_ready")]
        connection_file: Option<std::path::PathBuf>,
        /// Private parent/child bootstrap; the engine exits when stdin closes.
        #[arg(long, hide = true)]
        stdio_ready: bool,
    },
    #[command(visible_aliases = ["serve", "up"])]
    Headless {
        #[arg(long)]
        bind: Option<SocketAddr>,
        #[arg(long)]
        relay: Option<String>,
        #[arg(long)]
        login: bool,
        #[arg(long, conflicts_with = "pair_direct")]
        pair_server: Option<String>,
        #[arg(long, num_args = 0..=1, default_missing_value = "")]
        pair_direct: Option<String>,
    },
    Login {
        #[arg(long)]
        relay: Option<String>,
        #[arg(long)]
        palm: bool,
    },
    Logout {
        #[arg(long)]
        relay: Option<String>,
    },
    Pair {
        #[arg(long, required_unless_present = "direct", conflicts_with = "direct")]
        server: Option<String>,
        #[arg(long)]
        direct: Option<String>,
    },
    Status,
    /// Manage partner configuration.
    #[command(visible_aliases = ["partner", "bots"])]
    Bot {
        #[command(subcommand)]
        command: bots::Command,
    },
    Nodes {
        #[command(subcommand)]
        command: NodesCommand,
    },
    Sessions {
        #[command(subcommand)]
        command: sessions::Sessions,
    },
    Memory {
        #[command(subcommand)]
        command: Memory,
    },
    /// Bridge stdio JSON-RPC to the local Kode MCP Auth Broker (reads grant token from env).
    #[command(name = "mcp-proxy")]
    McpProxy {
        #[arg(long)]
        grant: String,
        #[arg(long)]
        server: Option<String>,
    },
}

#[derive(Subcommand)]
enum NodesCommand {
    List,
    /// List available agent backends on a node (defaults to --node or local host).
    Backends {
        #[arg(id = "target", value_name = "NODE")]
        node: Option<String>,
    },
}

#[derive(Clone, ValueEnum)]
enum Verdict {
    Approve,
    Reject,
    Blacklist,
}

#[derive(Subcommand)]
enum Memory {
    Pending,
    Review {
        id: String,
        verdict: Verdict,
        #[arg(long)]
        reason: Option<String>,
    },
    Search {
        query: String,
    },
    Recent,
}

pub(crate) struct Bridge {
    node: Option<String>,
    _ssh_tunnel: Option<kode_bridge::messaging::SshTunnel>,
    client: reqwest::Client,
    host: String,
    token: Option<String>,
}

impl Bridge {
    pub(crate) fn sessions_base(&self) -> String {
        self.node.as_ref().map_or_else(
            || "/api/v1/sessions".into(),
            |node| format!("/api/v1/nodes/{}/sessions", sessions::encode_id(node)),
        )
    }

    async fn connect(
        explicit_host: Option<String>,
        node: Option<String>,
        ssh: Option<String>,
        ssh_port: u16,
        remote_port: u16,
    ) -> Result<Self> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(2))
            .timeout(Duration::from_secs(60))
            .build()?;

        let explicit = explicit_host.or_else(|| {
            std::env::var("KODE_HOST")
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        });
        let env_token = std::env::var("KODE_TOKEN")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());

        let node = node.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
        if let Some(host) = ssh {
            let token = env_token
                .ok_or_else(|| anyhow!("set KODE_TOKEN to the remote bridge bearer token"))?;
            let tunnel = kode_bridge::messaging::SshTunnel::start_with_config_port(
                &kode_bridge::messaging::SshConfig {
                    host,
                    port: ssh_port,
                    remote_port,
                    config_file: None,
                },
            )
            .await?;
            return Ok(Self {
                host: tunnel.url.clone(),
                _ssh_tunnel: Some(tunnel),
                client,
                node,
                token: Some(token),
            });
        }
        if let Some(raw_host) = explicit {
            let host = kode_bridge::cloud_sync::normalize_server_url(&raw_host)
                .map_err(anyhow::Error::msg)?;
            let matched_wb_token = kode_bridge::host_discovery::workbench_connection_path()
                .and_then(|p| kode_bridge::host_discovery::read_connection_with_token(&p).ok())
                .flatten()
                .and_then(|(origin, wb_token, _)| (origin == host).then_some(wb_token));
            return Ok(Self {
                node,
                _ssh_tunnel: None,
                client,
                host,
                token: env_token.or(matched_wb_token),
            });
        }

        if let Some((origin, wb_token)) =
            kode_bridge::host_discovery::discover_workbench_bridge().await
        {
            return Ok(Self {
                node,
                _ssh_tunnel: None,
                client,
                host: origin,
                token: env_token.or(Some(wb_token)),
            });
        }

        let bind = kode_bridge::bridge_bind();
        let address = if bind.ip().is_unspecified() {
            SocketAddr::from(([127, 0, 0, 1], bind.port()))
        } else {
            bind
        };
        let host = kode_bridge::cloud_sync::normalize_server_url(&format!("http://{address}"))
            .map_err(anyhow::Error::msg)?;
        Ok(Self {
            node,
            _ssh_tunnel: None,
            client,
            host,
            token: env_token,
        })
    }

    pub(crate) async fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value> {
        let token = match &self.token {
            Some(tok) => tok.clone(),
            None => kode_bridge::load_or_init_bridge_token()?,
        };
        let url = format!("{}{}", self.host, path);
        for attempt in 0..8 {
            let mut request = self
                .client
                .request(method.clone(), &url)
                .bearer_auth(&token);
            if let Some(ref body) = body {
                request = request.json(body);
            }
            let response = request.send().await?;
            let status = response.status();
            let text = response.text().await?;
            if status == StatusCode::CONFLICT && attempt < 7 {
                tokio::time::sleep(Duration::from_millis(300)).await;
                continue;
            }
            if !status.is_success() {
                anyhow::bail!("bridge returned {status}: {text}");
            }
            if text.is_empty() {
                return Ok(json!({ "ok": true }));
            }
            return Ok(serde_json::from_str(&text)?);
        }
        unreachable!("conflict loop exits via return or bail")
    }

    async fn reload(&self) {
        if let Err(error) = self
            .request(Method::POST, "/api/v1/host/reload", None)
            .await
        {
            if !offline(&error) {
                eprintln!("Saved cloud settings, but the host could not reload them: {error}");
            }
        }
    }
}

fn offline(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<reqwest::Error>()
        .is_some_and(reqwest::Error::is_connect)
}

fn local_cloud() -> CloudSyncManager {
    CloudSyncManager::for_headless(kode_bridge::build_runtime_ctx(
        kode_core::config::Config::load(),
        String::new(),
    ))
}

fn show_qr(uri: &str) -> Result<()> {
    use qrcode::render::unicode;
    println!("{uri}");
    let code = qrcode::QrCode::new(uri.as_bytes())?
        .render::<unicode::Dense1x2>()
        .quiet_zone(true)
        .build();
    if std::io::stdout().is_terminal() {
        for line in code.lines() {
            println!("\x1b[30;47m{line}\x1b[0m");
        }
    } else {
        println!("{code}");
    }
    Ok(())
}

fn pair_uri(server: &str, id: &str, secret: &str) -> Result<String> {
    let server =
        kode_bridge::cloud_sync::normalize_server_url(server).map_err(anyhow::Error::msg)?;
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("server", &server)
        .append_pair("pairing_id", id)
        .append_pair("secret", secret)
        .finish();
    Ok(format!("kode://pair?{query}"))
}

async fn login(cloud: &CloudSyncManager, relay: &str, palm: bool) -> Result<()> {
    let handoff = cloud
        .qr_login_start(relay, palm)
        .await
        .map_err(anyhow::Error::msg)?;
    show_qr(&handoff.qr_payload)?;
    while kode_bridge::now_ms() / 1000 < handoff.expires_at {
        if cloud
            .qr_login_poll(&handoff, palm)
            .await
            .map_err(anyhow::Error::msg)?
            .is_some()
        {
            println!("Signed in to {relay}");
            return Ok(());
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
    Err(anyhow!("QR login expired"))
}

pub(crate) fn print_json(value: Value) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(&value)?);
    Ok(())
}

fn detect_multicall(argv0: Option<&str>) -> Option<&'static str> {
    let path = std::path::Path::new(argv0?);
    let name = if path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    {
        path.file_stem()?
    } else {
        path.file_name()?
    };
    match name.to_str()? {
        "kode-bridge" => Some("kode-bridge"),
        "kode-session-server" => Some("kode-session-server"),
        "kode-ssh-tunnel" => Some("kode-ssh-tunnel"),
        "kode-session-mcp" => Some("kode-session-mcp"),
        "kode-memory-mcp" => Some("kode-memory-mcp"),
        "kode-sync-server" => Some("kode-sync-server"),
        _ => None,
    }
}

mod stdio_proxy;

fn main() -> Result<()> {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--stdio-mcp-proxy")) {
        return tokio::runtime::Builder::new_current_thread().enable_all().build()?
            .block_on(stdio_proxy::run());
    }
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--mcp-proxy")) {
        let args = kode_bridge::messaging::mcp_proxy::parse_stdio_cli_args(
            std::env::args().skip(2),
        )?;
        return tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?
            .block_on(kode_bridge::messaging::mcp_proxy::run_stdio_from_process(args));
    }
    // A serial stdio helper does not need a worker per logical CPU. Select
    // the runtime before starting any threads, including on multicall installs.
    let alias = detect_multicall(std::env::args().next().as_deref());
    let helper = match alias {
        Some("kode-memory-mcp") => Some(false),
        Some("kode-session-mcp") => Some(true),
        None => match std::env::args().nth(1).as_deref() {
            Some("--kode-memory-mcp") => Some(false),
            Some("--kode-session-mcp") => Some(true),
            _ => None,
        },
        _ => None,
    };
    if let Some(shared) = helper {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
        return if shared {
            runtime.block_on(kode_bridge::session_mcp::run())
        } else {
            runtime.block_on(kode_memory::mcp_server::run())
        };
    }
    run_cli()
}

#[tokio::main]
async fn run_cli() -> Result<()> {
    match detect_multicall(std::env::args().next().as_deref()) {
        Some("kode-bridge") => return kode_bridge::run().await,
        Some("kode-session-server") => {
            return kode_bridge::messaging::server::run(std::env::args().skip(1)).await
        }
        Some("kode-ssh-tunnel") => {
            return kode_bridge::messaging::run_stdio_tunnel(std::env::args().skip(1)).await
        }
        Some("kode-sync-server") => return kode_sync_server::run_from_env().await,
        _ => {}
    }
    match std::env::args().nth(1).as_deref() {
        // Used by the shared deployment job after --bootstrap-workbench so the
        // unified service also installs the agents' memory_propose channel.
        Some("--kode-setup-memory-mcp") => { kode_bridge::headless_mcp::register(); return Ok(()) }
        Some("--kode-ssh-tunnel") => {
            return kode_bridge::messaging::run_stdio_tunnel(std::env::args().skip(2)).await
        }
        Some("--kode-workbench-server") => {
            return kode_bridge::messaging::server::run(std::env::args().skip(2)).await;
        }
        _ => {}
    }

    let Cli {
        host,
        node,
        ssh,
        ssh_port,
        remote_port,
        json,
        command,
    } = Cli::parse();
    let command = match command {
        Command::McpProxy { grant, server } => {
            let grant_id = kode_bridge::messaging::mcp_proxy::validate_grant_id_arg(&grant)?;
            let server_name = server
                .as_deref()
                .map(kode_bridge::messaging::mcp_proxy::validate_server_name)
                .transpose()?;
            return kode_bridge::messaging::mcp_proxy::run_stdio_from_process(
                kode_bridge::messaging::mcp_proxy::StdioProxyArgs {
                    grant_id,
                    server_name,
                },
            )
            .await;
        }
        Command::Bot { command } => {
            let remote = host.is_some() || ssh.is_some()
                || std::env::var("KODE_HOST").is_ok_and(|host| !host.trim().is_empty());
            anyhow::ensure!(node.is_none(), "use --host or --ssh to select the partner's host");
            let bridge = Bridge::connect(host, None, ssh, ssh_port, remote_port).await?;
            return bots::run(bridge, remote, command, json).await;
        }
        #[cfg(feature = "desktop-engine")]
        Command::DesktopEngine { connection_file, stdio_ready } => {
            let _ = fix_path_env::fix();
            return kode_engine::rpc::run(connection_file, stdio_ready).await;
        }
        Command::SyncServer { bind, database, public_url } => {
            let (bind, database, url) = kode_sync_server::resolve_config(bind, database, public_url)?;
            return kode_sync_server::run_server(bind, database, url).await;
        }
        Command::Headless {
            bind,
            relay,
            login: interactive,
            pair_server,
            pair_direct,
        } => {
            let bind = bind.unwrap_or_else(|| {
                let default = kode_bridge::bridge_bind();
                if pair_direct.is_some() && std::env::var_os("KODE_BRIDGE_BIND").is_none() {
                    SocketAddr::from(([0, 0, 0, 0], default.port()))
                } else {
                    default
                }
            });
            return kode_bridge::run_headless(bind, |cloud, pairings, actual| async move {
                if interactive || relay.is_some() {
                    let relay = cloud.relay_url(relay).map_err(anyhow::Error::msg)?;
                    if !cloud.signed_in(&relay) {
                        if !interactive {
                            anyhow::bail!("sign in to {relay} with --login");
                        }
                        login(&cloud, &relay, false).await?;
                    }
                    cloud.activate_relay(&relay).map_err(anyhow::Error::msg)?;
                }
                if let Some(server) = pair_server {
                    let invite = cloud
                        .configure_and_create_pairing(server.clone())
                        .await
                        .map_err(anyhow::Error::msg)?;
                    show_qr(&pair_uri(&server, &invite.pairing_id, &invite.secret)?)?;
                }
                if let Some(server) = pair_direct {
                    let server = if server.is_empty() {
                        direct_url(actual)?
                    } else {
                        server
                    };
                    let invite = pairings.create().map_err(anyhow::Error::msg)?;
                    show_qr(&pair_uri(&server, &invite.pairing_id, &invite.secret)?)?;
                }
                Ok(())
            })
            .await;
        }
        command => command,
    };
    let bridge = Bridge::connect(host, node, ssh, ssh_port, remote_port).await?;
    match command {
        Command::Headless { .. }
        | Command::SyncServer { .. }
        | Command::Bot { .. }
        | Command::McpProxy { .. } => unreachable!(),
        #[cfg(feature = "desktop-engine")]
        Command::DesktopEngine { .. } => unreachable!(),
        Command::Login { relay, palm } => {
            let cloud = local_cloud();
            let relay = cloud.relay_url(relay).map_err(anyhow::Error::msg)?;
            login(&cloud, &relay, palm).await?;
            bridge.reload().await;
            Ok(())
        }
        Command::Logout { relay } => {
            local_cloud()
                .logout_relay(relay)
                .await
                .map_err(anyhow::Error::msg)?;
            bridge.reload().await;
            Ok(())
        }
        Command::Pair {
            server: Some(server),
            ..
        } => {
            let invite = local_cloud()
                .configure_and_create_pairing(server.clone())
                .await
                .map_err(anyhow::Error::msg)?;
            bridge.reload().await;
            show_qr(&pair_uri(&server, &invite.pairing_id, &invite.secret)?)
        }
        Command::Pair {
            direct: Some(server),
            ..
        } => {
            let invite = bridge
                .request(Method::POST, "/api/v1/pairings", None)
                .await?;
            let id = invite["pairing_id"]
                .as_str()
                .ok_or_else(|| anyhow!("missing pairing id"))?;
            let secret = invite["secret"]
                .as_str()
                .ok_or_else(|| anyhow!("missing pairing secret"))?;
            show_qr(&pair_uri(&server, id, secret)?)
        }
        Command::Pair { .. } => unreachable!("clap requires a pairing mode"),
        Command::Status => {
            let mut status = match bridge
                .request(Method::GET, "/api/v1/host/status", None)
                .await
            {
                Ok(status) => status,
                Err(error) if offline(&error) => json!({"server":"offline","active_sessions":0,
                    "cloud":local_cloud().status(),
                    "memory":kode_bridge::memory_counts(&kode_bridge::MemoryHandle::open()).await}),
                Err(error) => return Err(error),
            };
            status["memory_runtime"] = kode_memory::runtime_context::health(status["server"] != "offline");
            print_json(status)
        }
        Command::Nodes {
            command: NodesCommand::List,
        } => print_json(bridge.request(Method::GET, "/api/v1/nodes", None).await?),
        Command::Nodes { command: NodesCommand::Backends { node } } => {
            let path = node.as_ref().or(bridge.node.as_ref()).map_or_else(
                || "/api/v1/backends".to_owned(),
                |n| format!("/api/v1/nodes/{}/backends", sessions::encode_id(n)),
            );
            print_json(bridge.request(Method::GET, &path, None).await?)
        }
        Command::Sessions { command } => sessions::run(&bridge, command).await,
        Command::Memory { command } => {
            let (method, path, body) = match command {
                Memory::Pending => (Method::GET, "/api/v1/memory/pending".into(), None),
                Memory::Recent => (Method::GET, "/api/v1/memory/recent".into(), None),
                Memory::Search { query } => {
                    let query = url::form_urlencoded::Serializer::new(String::new())
                        .append_pair("q", &query)
                        .finish();
                    (Method::GET, format!("/api/v1/memory/search?{query}"), None)
                }
                Memory::Review {
                    id,
                    verdict,
                    reason,
                } => {
                    let verdict = match verdict {
                        Verdict::Approve => json!({"kind":"approve"}),
                        Verdict::Reject => {
                            json!({"kind":"reject","reason":reason.unwrap_or_default()})
                        }
                        Verdict::Blacklist => {
                            json!({"kind":"blacklist","reason":reason.unwrap_or_default()})
                        }
                    };
                    let id: String = url::form_urlencoded::byte_serialize(id.as_bytes()).collect();
                    (
                        Method::POST,
                        format!("/api/v1/memory/pending/{id}/review"),
                        Some(json!({"verdict":verdict})),
                    )
                }
            };
            print_json(bridge.request(method, &path, body).await?)
        }
    }
}

fn direct_url(actual: SocketAddr) -> Result<String> {
    if actual.ip().is_unspecified() {
        let socket = std::net::UdpSocket::bind("0.0.0.0:0")?;
        socket.connect("192.0.2.1:9")?;
        return Ok(format!(
            "http://{}",
            SocketAddr::new(socket.local_addr()?.ip(), actual.port())
        ));
    }
    Ok(format!("http://{actual}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn multi_node_flags_parse() {
        let cli = Cli::try_parse_from(["kode", "nodes", "backends", "gpu-1"]).unwrap();
        assert!(matches!(cli.command, Command::Nodes { command: NodesCommand::Backends { node: Some(n) } } if n == "gpu-1"));
        for args in [
            "kode nodes list",
            "kode --node dev-box sessions list",
            "kode --node dev-box sessions create codex --prompt hi",
            "kode --ssh dev@host.example --remote-port 9870 sessions list",
        ] {
            let cli = Cli::try_parse_from(args.split_whitespace()).unwrap();
            if args.contains("--node") {
                assert_eq!(cli.node.as_deref(), Some("dev-box"));
            }
            if args.contains("--ssh") {
                assert_eq!(cli.ssh.as_deref(), Some("dev@host.example"));
                assert_eq!(cli.remote_port, 9870);
            }
        }
    }

    #[test]
    fn pair_uri_normalizes_origin_and_encodes_query() {
        let uri = pair_uri("https://sync.example.com/", "pair_1", "kp_secret").unwrap();
        assert_eq!(
            uri,
            "kode://pair?server=https%3A%2F%2Fsync.example.com&pairing_id=pair_1&secret=kp_secret"
        );
        assert!(pair_uri("ftp://sync.example.com", "pair_1", "kp_secret").is_err());
    }

    #[test]
    fn sessions_prune_parses_dry_run_apply_purge_and_node() {
        let dry = Cli::try_parse_from(["kode", "sessions", "prune", "--dry-run"]).unwrap();
        let Command::Sessions { command: sessions::Sessions::Prune { dry_run, apply, purge, .. } } = dry.command else { panic!("expected prune") };
        assert!(dry_run && !apply && !purge);
        let default = Cli::try_parse_from(["kode", "sessions", "prune"]).unwrap();
        let Command::Sessions { command: sessions::Sessions::Prune { apply, purge, .. } } = default.command else { panic!("expected prune") };
        assert!(!apply && !purge, "default is a read-only dry-run");
        let remote = Cli::try_parse_from(["kode", "--node", "dev-box", "sessions", "prune", "--apply", "--purge"]).unwrap();
        assert_eq!(remote.node.as_deref(), Some("dev-box"));
        let Command::Sessions { command: sessions::Sessions::Prune { apply, purge, .. } } = remote.command else { panic!("expected prune") };
        assert!(apply && purge);
        assert!(Cli::try_parse_from(["kode", "sessions", "prune", "--purge"]).is_err(), "purge requires apply");
        assert!(Cli::try_parse_from(["kode", "sessions", "prune", "--dry-run", "--apply"]).is_err());
    }

    #[test]
    fn cli_accepts_headless_aliases_and_multi_turn_session_subcommands() {
        for args in [
            vec![
                "kode",
                "headless",
                "--login",
                "--relay",
                "https://relay.example.com",
            ],
            vec!["kode", "serve", "--pair-direct"],
            vec!["kode", "up", "--pair-server", "https://sync.example.com"],
            vec!["kode", "pair", "--direct", "http://192.168.1.10:47870"],
            vec!["kode", "memory", "review", "mem-1", "approve"],
            vec!["kode", "sessions", "send", "1", "hello"],
            vec![
                "kode",
                "sessions",
                "send",
                "550e8400-e29b-41d4-a716-446655440000",
                "continue",
                "--wait",
            ],
            vec![
                "kode",
                "sessions",
                "create",
                "claude",
                "--runtime",
                "dsh",
                "--mode",
                "bypassPermissions",
                "--prompt",
                "inspect repo",
                "--wait",
            ],
            vec![
                "kode",
                "sessions",
                "read",
                "session-abc123",
                "--limit",
                "20",
            ],
            vec![
                "kode",
                "sessions",
                "watch",
                "550e8400-e29b-41d4-a716-446655440000",
            ],
            vec!["kode", "sessions", "interrupt", "1099511627777"],
            vec![
                "kode",
                "sessions",
                "answer",
                "1099511627777",
                "--choice",
                "1",
                "--submit",
            ],
            vec![
                "kode",
                "sessions",
                "answer",
                "1099511627777",
                "--accept-plan",
            ],
            vec!["kode", "sessions", "get", "kode:runtime:gui:1099511627777"],
        ] {
            assert!(
                Cli::try_parse_from(&args).is_ok(),
                "failed to parse CLI args: {args:?}"
            );
        }
    }

    #[tokio::test]
    async fn bridge_connect_discovers_workbench_and_retries_migration_conflict() {
        use axum::{
            http::{HeaderMap, StatusCode as AxumStatus},
            routing::{get, post},
            Json as AxumJson, Router,
        };
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        let attempts = Arc::new(AtomicUsize::new(0));
        let attempts_route = attempts.clone();
        let expected_token = "workbench-admin-token-for-cli-test-123456";

        let app = Router::new()
            .route(
                "/api/v1/host/status",
                get(move |headers: HeaderMap| async move {
                    let ok = headers.get("authorization").and_then(|v| v.to_str().ok())
                        == Some(&format!("Bearer {expected_token}"));
                    if ok {
                        (AxumStatus::OK, AxumJson(json!({ "server": "online" })))
                    } else {
                        (
                            AxumStatus::UNAUTHORIZED,
                            AxumJson(json!({ "error": "unauthorized" })),
                        )
                    }
                }),
            )
            .route(
                "/api/v1/sessions/uuid-1/input",
                post(move || {
                    let attempts_route = attempts_route.clone();
                    async move {
                        let n = attempts_route.fetch_add(1, Ordering::SeqCst);
                        if n < 2 {
                            (
                                AxumStatus::CONFLICT,
                                AxumJson(json!({
                                    "error": "conflict",
                                    "detail": "session is migrating between runtimes"
                                })),
                            )
                        } else {
                            (AxumStatus::OK, AxumJson(json!({ "ok": true })))
                        }
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = tempfile::tempdir().unwrap();
        let token_file = dir.path().join("workbench-admin.token");
        let conn_file = dir.path().join("workbench-connection.json");
        std::fs::write(&token_file, expected_token).unwrap();
        std::fs::write(
            &conn_file,
            json!({
                "url": origin,
                "token_file": token_file,
            })
            .to_string(),
        )
        .unwrap();

        let prev_wb = std::env::var_os("KODE_WORKBENCH_CONNECTION");
        let prev_host = std::env::var_os("KODE_HOST");
        let prev_tok = std::env::var_os("KODE_TOKEN");
        std::env::set_var("KODE_WORKBENCH_CONNECTION", &conn_file);
        std::env::remove_var("KODE_HOST");
        std::env::remove_var("KODE_TOKEN");

        let bridge = Bridge::connect(None, None, None, 22, 47870).await.unwrap();
        assert_eq!(bridge.host, origin);
        assert_eq!(bridge.token.as_deref(), Some(expected_token));

        let res = bridge
            .request(
                Method::POST,
                "/api/v1/sessions/uuid-1/input",
                Some(json!({ "text": "hello after handoff" })),
            )
            .await
            .unwrap();
        assert_eq!(res["ok"], true);
        assert_eq!(attempts.load(Ordering::SeqCst), 3);

        match prev_wb {
            Some(v) => std::env::set_var("KODE_WORKBENCH_CONNECTION", v),
            None => std::env::remove_var("KODE_WORKBENCH_CONNECTION"),
        }
        match prev_host {
            Some(v) => std::env::set_var("KODE_HOST", v),
            None => std::env::remove_var("KODE_HOST"),
        }
        match prev_tok {
            Some(v) => std::env::set_var("KODE_TOKEN", v),
            None => std::env::remove_var("KODE_TOKEN"),
        }
        server.abort();
    }
}

#[cfg(test)]
mod multicall_tests {
    use super::*;

    #[test]
    fn detects_only_legacy_names() {
        for name in [
            "kode-bridge",
            "kode-session-server",
            "kode-ssh-tunnel",
            "kode-session-mcp",
            "kode-memory-mcp",
            "kode-sync-server",
        ] {
            for path in [
                name.to_owned(),
                format!("/usr/local/bin/{name}"),
                format!("{name}.ExE"),
            ] {
                assert_eq!(detect_multicall(Some(&path)), Some(name));
            }
        }
        for path in [None, Some("kode"), Some("kode-bridge.old")] {
            assert_eq!(detect_multicall(path), None);
        }
    }

    #[test]
    fn parses_sync_server() {
        let cli = Cli::try_parse_from([
            "kode",
            "sync-server",
            "--bind",
            "127.0.0.1:8787",
            "--database",
            "/tmp/sync.db",
            "--public-url",
            "https://sync.example.com",
        ])
        .unwrap();
        let Command::SyncServer {
            bind,
            database,
            public_url,
        } = cli.command
        else {
            panic!("expected sync-server")
        };
        assert_eq!(bind, Some("127.0.0.1:8787".parse().unwrap()));
        assert_eq!(database, Some("/tmp/sync.db".into()));
        assert_eq!(public_url.as_deref(), Some("https://sync.example.com"));
    }

    #[test]
    fn parses_bot_role_upsert_and_sessions_create_bot_target_flags() {
        // 3A: kode bot role upsert supports --target-kind, --bot, --bot-session-mode (and --mode alias).
        assert!(Cli::try_parse_from([
            "kode", "bot", "role", "upsert", "主架构师",
            "--name", "UI 走查", "--description", "输出交互走查",
            "--target-kind", "bot", "--bot", "小艺（设计）", "--bot-session-mode", "main",
        ]).is_ok());
        assert!(Cli::try_parse_from([
            "kode", "bot", "role", "upsert", "主架构师",
            "--name", "UI 走查", "--description", "输出交互走查",
            "--bot", "bot_design_01", "--mode", "child",
        ]).is_ok());
        assert!(Cli::try_parse_from([
            "kode", "bot", "role", "upsert", "主架构师",
            "--name", "UI 走查", "--bot", "bot_1", "--bot-session-mode", "invalid",
        ]).is_err());

        // 3A: kode sessions create supports --bot, --bot-session-mode, --role without conflicting with --mode.
        assert!(Cli::try_parse_from([
            "kode", "sessions", "create",
            "--bot", "小艺（设计）", "--bot-session-mode", "child",
            "--mode", "plan", "--prompt", "走查暗色主题",
        ]).is_ok());
        assert!(Cli::try_parse_from([
            "kode", "sessions", "create",
            "--role", "design-review", "--bot-session-mode", "main",
            "--prompt", "按职责走查",
        ]).is_ok());
        assert!(Cli::try_parse_from([
            "kode", "sessions", "create",
            "--bot", "a", "--role", "b",
        ]).is_err());

        // 3A minimal set: no top-level `delegation` or `delegate` subcommands.
        assert!(Cli::try_parse_from(["kode", "delegation", "list"]).is_err());
        assert!(Cli::try_parse_from(["kode", "delegate", "--bot", "a"]).is_err());
    }

    #[test]
    fn mcp_proxy_subcommand_accepts_grant_id_and_rejects_secret_flags_in_argv() {
        let cli = Cli::try_parse_from(["kode", "mcp-proxy", "--grant", "grant_abc123", "--server", "tapd"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::McpProxy { ref grant, ref server }
                if grant == "grant_abc123" && server.as_deref() == Some("tapd")
        ));
        assert!(Cli::try_parse_from(["kode", "mcp-proxy", "--grant", "grant_abc123", "--token", "secret"]).is_err());
        assert!(Cli::try_parse_from(["kode", "mcp-proxy", "--grant", "grant_abc123", "--server", "--token=secret"]).is_err());
        assert!(Cli::try_parse_from(["kode", "mcp-proxy", "--grant", "grant_abc123", "--broker-url", "http://127.0.0.1:9999"]).is_err());
        assert!(kode_bridge::messaging::mcp_proxy::validate_grant_id_arg("kmg_secret_token").is_err());
        assert!(kode_bridge::messaging::mcp_proxy::validate_server_name("--token=secret").is_err());
    }
}
