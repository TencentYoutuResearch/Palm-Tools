//! WebSocket half of the node proxy. GUI's remote PTY transport opens this
//! endpoint on its local bridge; the bridge owns the SSH tunnel and link token.
//!
//! `/sessions/:sid/stream` is the push replacement for history polling: one
//! remote session's semantic events as SSE, read from the remote bridge's
//! `/ws` (direct/SSH) or the account relay's viewer socket (cloud).
use axum::{
    extract::{ws::Message as ClientMessage, ws::WebSocket, WebSocketUpgrade, Path},
    http::StatusCode,
    response::Response,
    routing::get,
    Extension, Router,
};
use futures_util::{SinkExt, StreamExt};
use std::{collections::HashMap, sync::Arc};
use tokio_tungstenite::tungstenite::protocol::Message as UpstreamMessage;

pub fn router(ctx: Arc<crate::Ctx>) -> Router {
    Router::new()
        .route("/api/v1/nodes/:node/ws", get(proxy_ws))
        .route("/api/v1/nodes/:node/sessions/:sid/stream", get(session_stream))
        .layer(Extension(ctx))
}

/// Byte frames never cross this stream; their order is the PTY's, not the
/// semantic timeline's, and the history API omits them too.
const SKIPPED_EVENTS: [&str; 3] = ["pty_bytes", "shell.pty_bytes", "pong"];

/// Keeps one session's events and the stream control frames a client needs
/// to resynchronize. Relay session ids are cloud ids; bridge ids are local.
fn stream_frame(raw: &str, sid: i64) -> Option<serde_json::Value> {
    let value: serde_json::Value = serde_json::from_str(raw).ok()?;
    let kind = value["type"].as_str()?;
    if SKIPPED_EVENTS.contains(&kind) || kind == kode_protocol::CONNECTION_HELLO_EVENT {
        return None;
    }
    let session = value["session_id"].as_i64();
    let control = session == Some(0)
        && matches!(kind, kode_protocol::STREAM_MISSED_EVENT | kode_protocol::STREAM_HEARTBEAT_EVENT);
    (session == Some(sid) || control).then(|| {
        serde_json::json!({
            "seq": value["seq"], "ts": value["ts"], "type": kind,
            "session_id": value["session_id"], "payload": value["payload"],
        })
    })
}

async fn session_stream(
    Extension(ctx): Extension<Arc<crate::Ctx>>,
    Path(params): Path<HashMap<String, String>>,
) -> Result<axum::response::sse::Sse<impl futures_util::Stream<Item = Result<axum::response::sse::Event, std::convert::Infallible>>>, WsError> {
    use axum::response::sse::{Event, KeepAlive, Sse};
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let node = params.get("node").cloned().unwrap_or_default();
    let sid: i64 = params
        .get("sid")
        .and_then(|s| s.parse().ok())
        .ok_or((StatusCode::BAD_REQUEST, "streaming requires a numeric session id".into()))?;
    let endpoint = crate::node_directory::stream_endpoint(&ctx, &node)
        .await
        .ok_or((StatusCode::NOT_IMPLEMENTED, "node has no live event transport".into()))?;
    let ws_url = |base: &str, query: String| {
        let host = base.trim_end_matches('/').trim_start_matches("http://").trim_start_matches("https://");
        format!("{}://{host}/ws?{query}", if base.starts_with("https://") { "wss" } else { "ws" })
    };
    let encode = |v: &str| url::form_urlencoded::byte_serialize(v.as_bytes()).collect::<String>();
    let request = match &endpoint {
        crate::node_directory::StreamEndpoint::Bridge { base, token } => ws_url(base, format!("token={}", encode(token)))
            .into_client_request()
            .ok(),
        crate::node_directory::StreamEndpoint::Relay { base, token, device_id } => {
            let mut request = ws_url(base, format!("device_id={}", encode(device_id))).into_client_request().ok();
            if let (Some(request), Ok(header)) = (request.as_mut(), format!("Bearer {token}").parse()) {
                request.headers_mut().insert("authorization", header);
            }
            request
        }
    }
    .ok_or((StatusCode::BAD_GATEWAY, "invalid upstream event URL".into()))?;
    let (upstream, _) = tokio::time::timeout(std::time::Duration::from_secs(10), tokio_tungstenite::connect_async(request))
        .await
        .map_err(|_| (StatusCode::GATEWAY_TIMEOUT, "upstream event socket timed out".into()))?
        .map_err(|_| (StatusCode::BAD_GATEWAY, "upstream event socket unavailable".into()))?;
    let (tx, rx) = tokio::sync::mpsc::channel::<serde_json::Value>(256);
    tokio::spawn(async move {
        let (mut sink, mut source) = upstream.split();
        loop {
            tokio::select! {
                frame = source.next() => match frame {
                    Some(Ok(UpstreamMessage::Text(raw))) => {
                        if let Some(event) = stream_frame(&raw, sid) {
                            // A full channel is a stalled client; dropping it ends
                            // the stream, and the client resumes from history.
                            if tx.try_send(event).is_err() { break }
                        }
                    }
                    Some(Ok(UpstreamMessage::Ping(bytes))) => { let _ = sink.send(UpstreamMessage::Pong(bytes)).await; }
                    Some(Ok(_)) => {}
                    _ => break,
                },
                _ = tx.closed() => break,
            }
        }
        let _ = sink.close().await;
    });
    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        let value = rx.recv().await?;
        let mut event = Event::default().json_data(&value).unwrap_or_else(|_| Event::default().comment("invalid"));
        if let Some(seq) = value["seq"].as_u64() {
            event = event.id(seq.to_string());
        }
        Some((Ok(event), rx))
    });
    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(std::time::Duration::from_secs(15))))
}

type WsError = (StatusCode, String);

async fn proxy_ws(
    Extension(ctx): Extension<Arc<crate::Ctx>>,
    Path(params): Path<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> Result<Response, WsError> {
    let node = params.get("node").cloned().unwrap_or_default();
    let calling = ctx
        .node_hub
        .lock()
        .upgrade()
        .map(|hub| hub.node_id().to_owned())
        .unwrap_or_default();
    let Some((base, token)) = crate::node_directory::ws_endpoint(&ctx, &node).await else {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "node has no available session transport".into(),
        ));
    };
    let host = base
        .trim_end_matches('/')
        .trim_start_matches("http://")
        .trim_start_matches("https://");
    let secure = base.starts_with("https://");
    let encoded = url::form_urlencoded::byte_serialize(token.as_bytes()).collect::<String>();
    let url = format!("{}://{host}/ws?token={encoded}", if secure { "wss" } else { "ws" });
    Ok(ws.on_upgrade(move |socket| async move {
        let request = axum::http::Request::builder()
            .uri(&url)
            .header("x-kode-node", calling)
            .body(())
            .ok();
        let Some(request) = request else { return };
        let Ok((upstream, _)) = tokio_tungstenite::connect_async(request).await else { return };
        pump(socket, upstream).await;
    }))
}

async fn pump(
    client: WebSocket,
    upstream: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) {
    let (mut client_sink, mut client_stream) = client.split();
    let (mut upstream_sink, mut upstream_stream) = upstream.split();
    loop {
        tokio::select! {
            frame = client_stream.next() => {
                let Some(frame) = frame else { break };
                let Ok(frame) = frame else { break };
                let Some(msg) = to_upstream(frame) else { break };
                if upstream_sink.send(msg).await.is_err() { break }
            }
            frame = upstream_stream.next() => {
                let Some(frame) = frame else { break };
                let Ok(frame) = frame else { break };
                let Some(msg) = to_client(frame) else { break };
                if client_sink.send(msg).await.is_err() { break }
            }
        }
    }
    let _ = client_sink.close().await;
    let _ = upstream_sink.close().await;
}

fn to_upstream(msg: ClientMessage) -> Option<UpstreamMessage> {
    Some(match msg {
        ClientMessage::Text(t) => UpstreamMessage::Text(t),
        ClientMessage::Binary(b) => UpstreamMessage::Binary(b),
        ClientMessage::Ping(b) => UpstreamMessage::Ping(b),
        ClientMessage::Pong(b) => UpstreamMessage::Pong(b),
        ClientMessage::Close(Some(c)) => UpstreamMessage::Close(Some(
            tokio_tungstenite::tungstenite::protocol::CloseFrame {
                code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::from(c.code),
                reason: c.reason.into(),
            },
        )),
        ClientMessage::Close(None) => UpstreamMessage::Close(None),
    })
}

fn to_client(msg: UpstreamMessage) -> Option<ClientMessage> {
    Some(match msg {
        UpstreamMessage::Text(t) => ClientMessage::Text(t),
        UpstreamMessage::Binary(b) => ClientMessage::Binary(b),
        UpstreamMessage::Ping(b) => ClientMessage::Ping(b),
        UpstreamMessage::Pong(b) => ClientMessage::Pong(b),
        UpstreamMessage::Close(Some(c)) => ClientMessage::Close(Some(axum::extract::ws::CloseFrame {
            code: u16::from(c.code),
            reason: c.reason.into(),
        })),
        UpstreamMessage::Close(None) => ClientMessage::Close(None),
        UpstreamMessage::Frame(_) => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_stream_keeps_one_session_and_resync_controls() {
        let frame = |session: i64, kind: &str| {
            serde_json::json!({"seq": 7, "ts": 1, "session_id": session, "type": kind, "payload": {"text": "hi"}}).to_string()
        };
        let kept = stream_frame(&frame(10, "message"), 10).unwrap();
        assert_eq!(kept["type"], "message");
        assert_eq!(kept["payload"]["text"], "hi");
        assert_eq!(kept["seq"], 7);
        assert!(stream_frame(&frame(11, "message"), 10).is_none(), "other sessions are filtered");
        assert!(stream_frame(&frame(10, "pty_bytes"), 10).is_none(), "byte frames never stream");
        assert!(stream_frame(&frame(0, kode_protocol::CONNECTION_HELLO_EVENT), 10).is_none());
        assert!(stream_frame(&frame(0, kode_protocol::STREAM_MISSED_EVENT), 10).is_some(), "clients resync on missed");
        assert!(stream_frame("not json", 10).is_none());
    }

    #[test]
    fn frames_round_trip_without_dropping_payload() {
        assert_eq!(
            to_upstream(ClientMessage::Text("hello".into())),
            Some(UpstreamMessage::Text("hello".into()))
        );
        assert_eq!(
            to_client(UpstreamMessage::Binary(vec![1, 2, 3])),
            Some(ClientMessage::Binary(vec![1, 2, 3]))
        );
    }
}
