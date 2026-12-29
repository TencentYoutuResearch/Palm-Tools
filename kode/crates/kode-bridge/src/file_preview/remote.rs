//! One-hop setup reads. Only the selected host opens files and authorizes
//! paths; the relay and intermediary never interpret a remote cwd locally.
use crate::{node_directory, session_images, Ctx};
use axum::http::{header, Uri};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

type Reply = (u16, Value);

#[cfg(test)]
mod tests;

fn failure(status: u16, detail: &str) -> Reply {
    let error = if status == 404 {
        "not_found"
    } else {
        "remote_artifact"
    };
    (status, json!({"error":error,"detail":detail}))
}

pub(crate) fn is_remote(ctx: &Ctx, node: &str) -> bool {
    !matches!(node, "local" | "self")
        && ctx
            .node_hub
            .lock()
            .upgrade()
            .is_none_or(|hub| node != hub.node_id())
}

async fn get(ctx: &Arc<Ctx>, node: &str, uri: Uri) -> Result<Value, Reply> {
    let response = node_directory::artifact_request(ctx, node, &uri)
        .await
        .map_err(|(status, message)| failure(status.as_u16(), &message))?;
    let status = response.status().as_u16();
    if status != 200 {
        let detail = match status {
            401 | 403 => "remote node denied access to this artifact",
            404 => "remote session or artifact not found; check the remote bridge version",
            413 => "remote artifact exceeds the preview limit",
            415 => "unsupported remote preview format",
            _ => "remote artifact request failed",
        };
        return Err(failure(
            if (400..600).contains(&status) {
                status
            } else {
                502
            },
            detail,
        ));
    }
    // An older bridge may ignore chunk=true and send a multi-GB binary body.
    if !response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|h| h.to_str().ok())
        .is_some_and(|mime| mime.starts_with("application/json"))
    {
        return Err(failure(
            501,
            "update the remote bridge and relay for chunked file reads",
        ));
    }
    let invalid = || failure(502, "invalid or oversized remote artifact reply");
    let bytes = axum::body::to_bytes(response.into_body(), 2 * 1024 * 1024)
        .await
        .map_err(|_| invalid())?;
    serde_json::from_slice(&bytes).map_err(|_| invalid())
}

async fn bounded(request: impl std::future::Future<Output = Result<Value, Reply>>) -> Reply {
    match tokio::time::timeout(Duration::from_secs(40), request).await {
        Ok(Ok(value)) => (200, value),
        Ok(Err(error)) => error,
        Err(_) => failure(504, "remote artifact request timed out"),
    }
}

// Publication replaces dto.id with a host-local id. Resolve a mirrored
// runtime's native identity in the destination's own id namespace.
async fn session_id(ctx: &Arc<Ctx>, node: &str, dto: &Value, id: u64) -> Result<u64, Reply> {
    if let Some(remote) = dto["remote_session_id"]
        .as_u64()
        .or_else(|| dto["remote_session_id"].as_str()?.parse().ok())
    {
        return Ok(remote);
    }
    let Some(key) = dto["runtime_session_id"].as_str() else {
        // Explicit node + local_session_id already names a target-side id.
        return Ok(id);
    };
    let key = key
        .strip_prefix(node)
        .and_then(|s| s.strip_prefix(':'))
        .unwrap_or(key);
    if let Ok(id) = key.parse() {
        return Ok(id);
    }
    let listing = get(ctx, node, Uri::from_static("/api/v1/sessions")).await?;
    let mut ids = listing["sessions"]
        .as_array()
        .or_else(|| listing.as_array())
        .into_iter()
        .flatten()
        .filter(|row| {
            ["runtime_session_id", "session_uuid", "native_thread_id"]
                .iter()
                .any(|field| row[*field] == key)
        })
        .filter_map(|row| row["id"].as_u64());
    match (ids.next(), ids.next()) {
        (Some(id), None) => Ok(id),
        (None, _) => Err(failure(404, "remote session identity not found")),
        _ => Err(failure(409, "ambiguous remote session identity")),
    }
}

pub(crate) async fn file(ctx: &Arc<Ctx>, payload: Value) -> Reply {
    let Some(id) = payload["local_session_id"].as_u64() else {
        return failure(400, "missing session");
    };
    let runtimes = ctx.runtimes.clone();
    let Ok(snapshot) = tokio::task::spawn_blocking(move || runtimes.snapshot(id)).await else {
        return failure(500, "session lookup failed");
    };
    let dto = snapshot.unwrap_or_default();
    let published = dto["node_id"].as_str().filter(|node| is_remote(ctx, node));
    let requested = payload["node_id"].as_str();
    if published.zip(requested).is_some_and(|(a, b)| a != b) {
        return failure(409, "session belongs to another node");
    }
    let Some(node) = published.or(requested).filter(|node| is_remote(ctx, node)) else {
        return super::read(ctx, payload, false).await;
    };
    if payload["local_only"] == true {
        return failure(409, "remote artifact forwarding loop refused");
    }
    let route = match payload["operation"].as_str() {
        Some("stat") => "fs-stat",
        Some("list") => "fs-list",
        Some("download") => "fs-download",
        Some("archive") => "fs-archive",
        None if payload["media"] == true => "media",
        None => "file-preview",
        _ => return failure(400, "unknown remote artifact operation"),
    };
    bounded(async {
        let sid = if published.is_some() {
            session_id(ctx, node, &dto, id).await?
        } else {
            id
        };
        let offset = payload["offset"].as_u64().unwrap_or_default();
        let query = {
            let mut query = url::form_urlencoded::Serializer::new(String::new());
            query
                .append_pair("path", payload["path"].as_str().unwrap_or_default())
                .append_pair("offset", &offset.to_string())
                .append_pair("chunk", "true");
            if payload["stat_only"] == true {
                query.append_pair("stat_only", "true");
            }
            if let Some(limit) = payload["chunk_limit"].as_u64() {
                query.append_pair("chunk_limit", &limit.to_string());
            }
            if let Some(archive) = payload["archive_id"].as_str() {
                query.append_pair("archive_id", archive);
            }
            query.finish()
        };
        let uri = format!("/api/v1/sessions/{sid}/{route}?{query}")
            .parse()
            .map_err(|_| failure(400, "invalid remote file request"))?;
        let mut reply = get(ctx, node, uri).await?;
        if route == "fs-stat" {
            if let Some(metadata) = reply.as_object_mut() {
                metadata.remove("absolutePath");
            }
        }
        if !matches!(route, "fs-stat" | "fs-list") && reply["offset"].as_u64() != Some(offset) {
            return Err(failure(502, "invalid remote file offset"));
        }
        Ok(reply)
    })
    .await
}

pub(crate) async fn image(ctx: &Arc<Ctx>, payload: Value) -> Reply {
    let id = payload["id"].as_str().unwrap_or_default();
    if !session_images::valid_id(id) {
        return failure(400, "invalid image id");
    }
    let offset = payload["offset"].as_u64().unwrap_or_default();
    let node = match payload["node_id"].as_str() {
        Some(node) if is_remote(ctx, node) => {
            if payload["local_only"] == true {
                return failure(409, "remote image forwarding loop refused");
            }
            node.to_owned()
        }
        requested => {
            let local = session_images::read(json!({"id":id,"offset":offset})).await;
            if local.0 != 404 || requested.is_some() || payload["local_only"] == true {
                return local;
            }
            let Some(source) = ctx
                .runtimes
                .image_node(id)
                .filter(|node| is_remote(ctx, node))
            else {
                return local;
            };
            source
        }
    };
    bounded(async {
        let uri = format!("/api/v1/images/{id}?offset={offset}&local_only=true")
            .parse()
            .map_err(|_| failure(400, "invalid image request"))?;
        let reply = get(ctx, &node, uri).await?;
        if reply["id"] != id || reply["offset"] != offset {
            return Err(failure(502, "invalid remote image chunk"));
        }
        Ok(reply)
    })
    .await
}
