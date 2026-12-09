//! WebSocket half of the node proxy. GUI's remote PTY transport opens this
//! endpoint on its local bridge; the bridge owns the SSH tunnel and link token.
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
        .layer(Extension(ctx))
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
