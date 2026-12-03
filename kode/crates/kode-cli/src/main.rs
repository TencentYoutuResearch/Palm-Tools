use std::{io::IsTerminal, net::SocketAddr, time::Duration};

use anyhow::{anyhow, Result};
use clap::{Parser, Subcommand, ValueEnum};
use kode_bridge::cloud_sync::CloudSyncManager;
use reqwest::Method;
use serde_json::{json, Value};

#[derive(Parser)]
#[command(name = "kode", version)]
struct Cli {
    /// Local bridge URL for management commands.
    #[arg(long, global = true)]
    host: Option<String>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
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
    Sessions {
        #[command(subcommand)]
        command: Sessions,
    },
    Memory {
        #[command(subcommand)]
        command: Memory,
    },
}

#[derive(Subcommand)]
enum Sessions {
    List,
    Create {
        backend: String,
        #[arg(long)]
        cwd: Option<String>,
        #[arg(long)]
        model: Option<String>,
    },
    Send {
        id: u64,
        text: String,
    },
    Kill {
        id: u64,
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

struct Bridge {
    client: reqwest::Client,
    host: String,
}

impl Bridge {
    fn new(host: Option<String>) -> Result<Self> {
        let host = host.unwrap_or_else(|| {
            let bind = kode_bridge::bridge_bind();
            let address = if bind.ip().is_unspecified() {
                SocketAddr::from(([127, 0, 0, 1], bind.port()))
            } else {
                bind
            };
            format!("http://{address}")
        });
        Ok(Self {
            host: kode_bridge::cloud_sync::normalize_server_url(&host)
                .map_err(anyhow::Error::msg)?,
            client: reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(2))
                .timeout(Duration::from_secs(60))
                .build()?,
        })
    }

    async fn request(&self, method: Method, path: &str, body: Option<Value>) -> Result<Value> {
        let mut request = self
            .client
            .request(method, format!("{}{}", self.host, path))
            .bearer_auth(kode_bridge::load_or_init_bridge_token()?);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await?;
        let status = response.status();
        let text = response.text().await?;
        if !status.is_success() {
            anyhow::bail!("bridge returned {status}: {text}");
        }
        if text.is_empty() {
            return Ok(json!({"ok":true}));
        }
        Ok(serde_json::from_str(&text)?)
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

fn print_json(value: Value) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(&value)?);
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    let Cli { host, command } = Cli::parse();
    let bridge = Bridge::new(host)?;
    match command {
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
            kode_bridge::run_headless(bind, |cloud, pairings, actual| async move {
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
            .await
        }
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
            let status = match bridge
                .request(Method::GET, "/api/v1/host/status", None)
                .await
            {
                Ok(status) => status,
                Err(error) if offline(&error) => json!({"server":"offline","active_sessions":0,
                    "cloud":local_cloud().status(),
                    "memory":kode_bridge::memory_counts(&kode_bridge::MemoryHandle::open()).await}),
                Err(error) => return Err(error),
            };
            print_json(status)
        }
        Command::Sessions { command } => {
            let (method, path, body) = match command {
                Sessions::List => (Method::GET, "/api/v1/sessions".into(), None),
                Sessions::Create {
                    backend,
                    cwd,
                    model,
                } => (
                    Method::POST,
                    "/api/v1/sessions".into(),
                    Some(json!({"backend_key":backend,"cwd":cwd,"model":model})),
                ),
                Sessions::Send { id, text } => (
                    Method::POST,
                    format!("/api/v1/sessions/{id}/input"),
                    Some(json!({"text":text})),
                ),
                Sessions::Kill { id } => (Method::DELETE, format!("/api/v1/sessions/{id}"), None),
            };
            print_json(bridge.request(method, &path, body).await?)
        }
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
    fn pair_uri_normalizes_origin_and_encodes_query() {
        let uri = pair_uri("https://sync.example.com/", "pair_1", "kp_secret").unwrap();
        assert_eq!(
            uri,
            "kode://pair?server=https%3A%2F%2Fsync.example.com&pairing_id=pair_1&secret=kp_secret"
        );
        assert!(pair_uri("ftp://sync.example.com", "pair_1", "kp_secret").is_err());
    }

    #[test]
    fn cli_accepts_headless_aliases_and_management_subcommands() {
        for args in [
            vec!["kode", "headless", "--login", "--relay", "https://relay.example.com"],
            vec!["kode", "serve", "--pair-direct"],
            vec!["kode", "up", "--pair-server", "https://sync.example.com"],
            vec!["kode", "pair", "--direct", "http://192.168.1.10:47870"],
            vec!["kode", "memory", "review", "mem-1", "approve"],
            vec!["kode", "sessions", "send", "1", "hello"],
        ] {
            assert!(Cli::try_parse_from(args).is_ok());
        }
    }
}
