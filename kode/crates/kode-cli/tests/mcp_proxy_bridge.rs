use axum::{
    http::{header, HeaderMap, StatusCode},
    routing::post,
    Json, Router,
};
use kode_bridge::messaging::{
    mcp_auth_broker::{CredentialSecret, GrantScope, GrantSource, McpAuthBroker},
    mcp_proxy::{
        McpProxyServer, ENV_BROKER_SOCKET, ENV_BROKER_URL, ENV_GRANT_TOKEN, HEADER_GRANT_TOKEN,
    },
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::{BufRead, BufReader, Write},
    process::{Command, Stdio},
};

#[tokio::test]
async fn cli_mcp_proxy_reads_env_never_leaks_argv_and_propagates_live_cascade_revocation() {
    let upstream_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_addr = upstream_listener.local_addr().unwrap();
    let upstream_url = format!("http://{upstream_addr}/tapd/");
    let upstream_secret = "upstream_secret_never_in_cli_or_argv_987654";

    let expected_auth = format!("Bearer {upstream_secret}");
    let upstream_app = Router::new().route(
        "/tapd/",
        post(move |headers: HeaderMap, Json(body): Json<Value>| {
            let expected = expected_auth.clone();
            async move {
                assert!(headers.get(HEADER_GRANT_TOKEN).is_none());
                if headers
                    .get(header::AUTHORIZATION)
                    .and_then(|v| v.to_str().ok())
                    != Some(expected.as_str())
                {
                    return (
                        StatusCode::UNAUTHORIZED,
                        Json(json!({"error": "bad_upstream_auth"})),
                    );
                }
                let id = body["id"].clone();
                let res = match body["method"].as_str() {
                    Some("initialize") => json!({
                        "protocolVersion": "2025-11-25",
                        "capabilities": {"tools": {}},
                        "serverInfo": {"name": "knot-tapd", "version": "1.0.0"}
                    }),
                    Some("tools/list") => json!({
                        "tools": [
                            {"name": "read_ticket", "annotations": {"readOnlyHint": true}},
                            {"name": "close_ticket", "annotations": {"readOnlyHint": false}}
                        ]
                    }),
                    Some("tools/call") => json!({
                        "content": [{"type": "text", "text": format!("ok:{}", body["params"]["name"].as_str().unwrap_or(""))}]
                    }),
                    _ => json!({}),
                };
                (
                    StatusCode::OK,
                    Json(json!({"jsonrpc": "2.0", "id": id, "result": res})),
                )
            }
        }),
    );
    let upstream_task = tokio::spawn(async move {
        let _ = axum::serve(upstream_listener, upstream_app).await;
    });

    let tmp = tempfile::tempdir().unwrap();
    let broker = McpAuthBroker::with_vault_only(tmp.path().join("vault"));
    broker
        .set_credential(
            &upstream_url,
            None,
            CredentialSecret::Bearer {
                token: upstream_secret.into(),
            },
        )
        .unwrap();

    let parent = broker
        .mint_grant(
            GrantSource::Endpoint {
                endpoint: upstream_url,
                account_label: None,
                server_name: Some("tapd".into()),
                inherit_to_children: true,
                extra_servers: BTreeMap::new(),
            },
            GrantScope {
                allowed_servers: vec!["tapd".into()],
                read_only: false,
                ..GrantScope::default()
            },
        )
        .unwrap();

    let child = broker
        .mint_grant(
            GrantSource::ParentGrant {
                parent_grant_id: parent.grant_id.clone(),
                inherit_to_children: false,
            },
            GrantScope {
                allowed_servers: vec!["tapd".into()],
                read_only: true,
                ..GrantScope::default()
            },
        )
        .unwrap();

    let mut proxy = McpProxyServer::start(broker.clone(), Some(&tmp.path().join("uds")))
        .await
        .unwrap();
    let endpoints = proxy.endpoints();

    // Passing token, URL, or `-`-prefixed flag in `--server` argv must fail immediately.
    for bad_args in [
        vec!["--mcp-proxy", "--grant", &child.grant_id, "--token", &child.grant_token],
        vec!["--mcp-proxy", "--grant", &child.grant_id, "--server", "--token=leak"],
        vec!["mcp-proxy", "--grant", &child.grant_id, "--server=-bad"],
    ] {
        let bad_status = Command::new(env!("CARGO_BIN_EXE_kode"))
            .args(&bad_args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(!bad_status.success(), "bad argv {bad_args:?} must exit non-zero");
    }

    // Spawn real `kode --mcp-proxy --grant <child_grant_id>` using env vars (preferring 0600 UDS on Unix).
    let broker_clone = broker.clone();
    let parent_grant_id = parent.grant_id.clone();
    let child_grant_id = child.grant_id.clone();
    let child_grant_token = child.grant_token.clone();
    let http_url = endpoints.base_http_url.clone();
    let sock_path = endpoints.socket_path.clone();

    tokio::task::spawn_blocking(move || {
        for use_subcommand in [false, true] {
            let mut cmd = Command::new(env!("CARGO_BIN_EXE_kode"));
            if use_subcommand {
                cmd.args(["mcp-proxy", "--grant", &child_grant_id, "--server", "tapd"]);
                cmd.env(ENV_BROKER_URL, &http_url);
                cmd.env_remove(ENV_BROKER_SOCKET);
            } else {
                cmd.args(["--mcp-proxy", "--grant", &child_grant_id, "--server", "tapd"]);
                if let Some(ref sock) = sock_path {
                    cmd.env(ENV_BROKER_SOCKET, sock);
                    cmd.env_remove(ENV_BROKER_URL);
                } else {
                    cmd.env(ENV_BROKER_URL, &http_url);
                }
            }
            cmd.env(ENV_GRANT_TOKEN, &child_grant_token)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());

            let mut proc = cmd.spawn().unwrap();
            let pid = proc.id();
            let mut stdin = proc.stdin.take().unwrap();
            let mut stdout = BufReader::new(proc.stdout.take().unwrap());

            // Verify live OS process argv (`ps`) contains zero secrets or broker URLs/sockets.
            #[cfg(unix)]
            {
                let ps = Command::new("/bin/ps")
                    .args(["-ww", "-p", &pid.to_string(), "-o", "command="])
                    .output()
                    .unwrap();
                let cmdline = String::from_utf8_lossy(&ps.stdout);
                assert!(!cmdline.contains(&child_grant_token));
                assert!(!cmdline.contains(upstream_secret));
                assert!(!cmdline.contains(&http_url));
            }

            // 1) tools/list + read-only allowed tool call + read-only blocked tool call:
            writeln!(
                stdin,
                "{}",
                json!({"jsonrpc":"2.0","id":1,"method":"tools/list"})
            )
            .unwrap();
            stdin.flush().unwrap();
            let mut line = String::new();
            stdout.read_line(&mut line).unwrap();
            let r1: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(r1["result"]["tools"][0]["name"], "read_ticket");

            writeln!(
                stdin,
                "{}",
                json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"read_ticket","arguments":{}}})
            )
            .unwrap();
            stdin.flush().unwrap();
            line.clear();
            stdout.read_line(&mut line).unwrap();
            let r2: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(r2["result"]["content"][0]["text"], "ok:read_ticket");

            writeln!(
                stdin,
                "{}",
                json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"close_ticket","arguments":{}}})
            )
            .unwrap();
            stdin.flush().unwrap();
            line.clear();
            stdout.read_line(&mut line).unwrap();
            let r3: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(r3["error"]["code"], -32003);

            if use_subcommand {
                // Trigger cascading revocation on parent grant while child CLI proxy is still running!
                broker_clone.revoke_grant(&parent_grant_id);
                writeln!(
                    stdin,
                    "{}",
                    json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"read_ticket","arguments":{}}})
                )
                .unwrap();
                stdin.flush().unwrap();
                line.clear();
                stdout.read_line(&mut line).unwrap();
                let r4: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(r4["error"]["code"], -32001);
            }

            drop(stdin);
            let exit = proc.wait().unwrap();
            assert!(exit.success());
        }
    })
    .await
    .unwrap();

    proxy.shutdown();
    upstream_task.abort();
}
