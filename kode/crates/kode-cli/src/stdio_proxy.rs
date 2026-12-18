//! Companion to DSH tool-proxy.js: stateless, POST-only JSON transport.
use anyhow::{bail, ensure, Context, Result};
use reqwest::{Client, Url};
use serde_json::{json, Value};
use std::{io::Write, time::Duration};
use tokio::{io::AsyncBufReadExt, task::JoinSet};

const VERSION: &str = "2025-11-25";

fn endpoint(raw: &str) -> Result<Url> {
    let url = Url::parse(raw)?;
    ensure!(
        url.scheme() == "http"
            && url.host_str() == Some("127.0.0.1")
            && url.path() == "/mcp"
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "Agent tool proxy must be the Host loopback endpoint"
    );
    Ok(url)
}

struct Host {
    client: Client,
    url: Url,
    token: String,
    version: Option<String>,
}

impl Host {
    async fn post(&self, body: &Value) -> Result<Value> {
        let mut req = self
            .client
            .post(self.url.clone())
            .bearer_auth(&self.token)
            .header("accept", "application/json, text/event-stream")
            .json(body);
        if let Some(v) = &self.version {
            req = req.header("mcp-protocol-version", v);
        }
        let res = req.send().await?.error_for_status()?;
        if body.get("id").is_none() {
            return Ok(Value::Null);
        }
        let reply = res.json::<Value>().await?;
        ensure!(
            reply["jsonrpc"] == "2.0"
                && reply["id"] == body["id"]
                && (reply.get("result").is_some() ^ reply.get("error").is_some()),
            "Invalid MCP response"
        );
        Ok(reply)
    }

    async fn connect(&mut self) -> Result<()> {
        let init = self
            .post(
                &json!({"jsonrpc":"2.0","id":0,"method":"initialize","params":{
            "clientInfo":{"name":"kode-stdio-tool-proxy","version":"0.1.0"},
            "capabilities":{},"protocolVersion":VERSION}}),
            )
            .await?;
        self.version = Some(
            init["result"]["protocolVersion"]
                .as_str()
                .context("MCP initialization failed")?
                .to_owned(),
        );
        self.post(&json!({"jsonrpc":"2.0","method":"notifications/initialized"}))
            .await?;
        Ok(())
    }

    async fn dispatch(&self, mut request: Value) -> Value {
        let id = request["id"].clone();
        let result = match request["method"].as_str() {
            Some("initialize") => {
                let version = match request["params"]["protocolVersion"].as_str() {
                    Some(
                        v @ ("2024-10-07" | "2024-11-05" | "2025-03-26" | "2025-06-18" | VERSION),
                    ) => v,
                    _ => VERSION,
                };
                json!({"protocolVersion":version,"capabilities":{"tools":{}},"serverInfo":{"name":"kode-dsh-agent-tools","version":"0.1.0"}})
            }
            Some("ping") => json!({}),
            Some("tools/list" | "tools/call") => {
                if request["method"] == "tools/list" {
                    request.as_object_mut().unwrap().remove("params");
                } else if !request["params"]["name"].is_string()
                    || request["params"]
                        .get("arguments")
                        .is_some_and(|v| !v.is_object())
                {
                    return error(id, -32602, "Invalid tool parameters");
                }
                return match self.post(&request).await {
                    Ok(reply) => reply,
                    Err(e)
                        if e.downcast_ref::<reqwest::Error>()
                            .is_some_and(|e| e.is_timeout()) =>
                    {
                        error(id, -32001, "Request timed out")
                    }
                    Err(e) => error(id, -32603, &e.to_string()),
                };
            }
            _ => return error(id, -32601, "Method not found"),
        };
        json!({"jsonrpc":"2.0","id":id,"result":result})
    }
}

fn error(id: Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

pub async fn run() -> Result<()> {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::spawn(async move {
            term.recv().await;
            // Blocking stdin reads cannot be cancelled by dropping the runtime.
            std::process::exit(0);
        });
    }
    let args = std::env::args().skip(2).collect::<Vec<_>>();
    let raw = match args.as_slice() {
        [] => std::env::var("KODE_TOOL_PROXY_URL")?,
        [flag, url] if flag == "--url" => url.clone(),
        _ => bail!("usage: kode --stdio-mcp-proxy [--url URL]"),
    };
    let mut host = Host {
        url: endpoint(&raw)?,
        token: std::fs::read_to_string(
            std::env::var_os("KODE_TOOL_PROXY_TOKEN_FILE")
                .context("missing KODE_TOOL_PROXY_TOKEN_FILE")?,
        )?
        .trim()
        .into(),
        client: Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(60))
            .build()?,
        version: None,
    };
    host.connect().await?;
    let host = std::sync::Arc::new(host);
    let mut lines = tokio::io::BufReader::new(tokio::io::stdin()).lines();
    let mut jobs = JoinSet::new();
    let mut eof = false;
    while !eof || !jobs.is_empty() {
        tokio::select! {
            line=lines.next_line(), if !eof && jobs.len()<64=>{
                let Some(line)=line? else {eof=true;continue};
                let Ok(req)=serde_json::from_str::<Value>(&line) else {continue};
                if req["jsonrpc"]!="2.0" || !(req["id"].is_string() || req["id"].is_number()) || !req["method"].is_string(){continue}
                let host=host.clone();
                jobs.spawn(async move {host.dispatch(req).await});
            }
            Some(reply)=jobs.join_next(), if !jobs.is_empty()=>{
                let mut out=std::io::stdout().lock();
                writeln!(out,"{}",reply?)?;
                out.flush()?;
            }
        }
    }
    Ok(())
}

#[test]
fn rejects_credential_exfiltration() {
    for url in [
        "https://127.0.0.1/mcp",
        "http://localhost/mcp",
        "http://127.0.0.1@evil.test/mcp",
        "http://x@127.0.0.1/mcp",
        "http://127.0.0.1/mcp?x",
        "http://127.0.0.1/mcp#x",
        "http://127.0.0.1/",
    ] {
        assert!(endpoint(url).is_err());
    }
}
