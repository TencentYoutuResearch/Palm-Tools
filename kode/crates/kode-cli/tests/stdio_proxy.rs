use axum::{http::HeaderMap, routing::post, Json, Router};
use serde_json::{json, Value};
use std::{
    io::Write,
    process::{Command, Stdio},
};

#[tokio::test]
async fn proxy_handshake_tool_calls_ping_and_errors() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    let router=Router::new().route("/mcp",post(|headers:HeaderMap,Json(body):Json<Value>|async move{
        assert_eq!(headers["authorization"],"Bearer test");
        assert!(headers["accept"].to_str().unwrap().contains("text/event-stream"));
        if body["method"]!="initialize"{assert_eq!(headers["mcp-protocol-version"],"2025-06-18");}
        let result=match body["method"].as_str().unwrap(){
            "initialize"=>{assert_eq!(body["params"]["clientInfo"]["name"],"kode-stdio-tool-proxy");json!({"protocolVersion":"2025-06-18","capabilities":{"tools":{}}})}
            "notifications/initialized"=>return Json(Value::Null),
            "tools/list"=>json!({"tools":[]}),
            "tools/call" if body["params"]["name"]=="echo"=>json!({"content":[{"type":"text","text":body["params"]["arguments"]["message"]}]}),
            "tools/call"=>return Json(json!({"jsonrpc":"2.0","id":body["id"],"error":{"code":-32603,"message":"unknown"}})),
            _=>panic!("unexpected upstream method")
        };
        Json(json!({"jsonrpc":"2.0","id":body["id"],"result":result}))
    }));
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    tokio::task::spawn_blocking(move||{
        let mut token=tempfile::NamedTempFile::new().unwrap();
        writeln!(token,"test").unwrap();
        for flag in [false,true]{
            let mut cmd=Command::new(env!("CARGO_BIN_EXE_kode"));
            cmd.arg("--stdio-mcp-proxy").env("KODE_TOOL_PROXY_TOKEN_FILE",token.path()).env_remove("KODE_TOOL_PROXY_URL");
            if flag{cmd.args(["--url",&url]);}else{cmd.env("KODE_TOOL_PROXY_URL",&url);}
            let mut child=cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
            let mut input=child.stdin.take().unwrap();
            writeln!(input,"{}",json!({"jsonrpc":"2.0","method":"notifications/initialized"})).unwrap();
            for (id,method) in ["initialize","ping","tools/list","tools/call","tools/call","other"].iter().enumerate(){
                writeln!(input,"{}",json!({"jsonrpc":"2.0","method":method,"id":id,"params":{"protocolVersion":"2024-11-05","name":if id==3{"echo"}else{"missing"},"arguments":{"message":"你好"}}})).unwrap()
            }
            drop(input);
            let out=child.wait_with_output().unwrap();
            assert!(out.status.success());
            let mut replies:Vec<Value>=String::from_utf8(out.stdout).unwrap().lines().map(|s|serde_json::from_str(s).unwrap()).collect();
            replies.sort_by_key(|r|r["id"].as_u64());
            assert_eq!(replies.len(),6);
            assert_eq!(replies[0]["result"]["protocolVersion"],"2024-11-05");
            assert_eq!(replies[1]["result"],json!({}));
            assert_eq!(replies[2]["result"]["tools"],json!([]));
            assert_eq!(replies[3]["result"]["content"][0]["text"],"你好");
            assert_eq!(replies[4]["error"]["message"],"unknown");
            assert_eq!(replies[5]["error"]["code"],-32601);
        }
    }).await.unwrap();
    server.abort();
}
