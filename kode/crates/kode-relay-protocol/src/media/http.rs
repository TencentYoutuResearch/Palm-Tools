use axum::{
    Json,
    body::Body,
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use base64::Engine;
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};
use std::{future::Future, io, sync::Arc};

use super::{
    ByteRange, NO_STORE, REVALIDATE, ReadOptions, VARY, download_disposition, etag_matches, mime,
    weak_etag,
};

const CHUNK: u64 = crate::IMAGE_CHUNK_BYTES as u64;
const PREFETCH: usize = 3;
type Reply = (u16, Value);

fn request_payload(base: &Value, offset: u64, options: ReadOptions) -> Value {
    let mut payload = base.clone();
    payload["offset"] = json!(offset);
    options.apply(&mut payload);
    payload
}

fn validator(size: u64, reply: &Value) -> Option<String> {
    if let Some(stamp) = reply["mtime"].as_str() {
        return weak_etag(size, stamp);
    }
    let tag = reply["etag"].as_str()?;
    let stamp = tag
        .strip_prefix(&format!("W/\"{size:x}-"))?
        .strip_suffix('"')?;
    let (seconds, nanos) = stamp.split_once('.')?;
    let millis = u64::from_str_radix(seconds, 16)
        .ok()?
        .checked_mul(1000)?
        .checked_add(u64::from_str_radix(nanos, 16).ok()? / 1_000_000)?;
    if reply["mtimeMs"].as_u64()? != millis {
        return None;
    }
    weak_etag(size, stamp)
}

/// Set up a ranged response, then read at most three chunks ahead of the client.
/// Dropping the body drops the in-flight RPC futures and their pending guards.
pub async fn serve<F, Fut, E>(
    headers: &HeaderMap,
    method: Method,
    path: &str,
    payload: Value,
    read: F,
    download: bool,
) -> Result<Response, E>
where
    F: Fn(Value) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<Reply, E>> + Send,
{
    let archive = payload["operation"] == "archive";
    let head = method == Method::HEAD;
    let validators = headers.get_all(header::IF_NONE_MATCH);
    let requested = (!archive)
        .then(|| {
            let mut ranges = headers.get_all(header::RANGE).iter();
            let first = ranges.next()?;
            if ranges.next().is_some() {
                return None;
            }
            ByteRange::parse(first.to_str().ok()?)
        })
        .flatten();
    let stat_only = head
        || headers.contains_key(header::IF_NONE_MATCH)
        || matches!(requested, Some(ByteRange::Suffix(_)));
    let options = if archive {
        ReadOptions::default()
    } else if stat_only {
        ReadOptions {
            stat_only: Some(true),
            ..ReadOptions::default()
        }
    } else {
        let limit = match requested {
            Some(ByteRange::From {
                start,
                end: Some(end),
            }) => end.saturating_sub(start).saturating_add(1).min(CHUNK),
            _ => CHUNK,
        };
        ReadOptions {
            stat_only: None,
            chunk_limit: Some(limit),
        }
    };
    let offset = match requested {
        Some(ByteRange::From { start, .. }) if options.stat_only.is_none() => start,
        _ => 0,
    };
    let mut legacy = false;
    let (mut status, mut first) = if stat_only && !archive {
        let mut stat = request_payload(&payload, 0, ReadOptions::default());
        stat["operation"] = json!("stat");
        let (status, mut metadata) = read(stat).await?;
        if matches!(status, 400 | 405 | 415 | 501)
            || (status == 200
                && metadata["kind"] != "directory"
                && (metadata["size"].as_u64().is_none()
                    || metadata["kind"].as_str().is_none()
                    || (!download && metadata.get("mime").is_none())))
        {
            read(request_payload(&payload, offset, options)).await?
        } else {
            if status == 200 && download && metadata["kind"] != "directory" {
                metadata["mime"] = json!("application/octet-stream");
            }
            (status, metadata)
        }
    } else {
        read(request_payload(&payload, offset, options)).await?
    };
    if status == 400 && (options.stat_only.is_some() || options.chunk_limit.is_some()) {
        legacy = true;
        (status, first) = read(request_payload(&payload, 0, ReadOptions::default())).await?;
    }
    if status != 200 {
        return Ok((
            StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
            Json(first),
        )
            .into_response());
    }
    let expected = if download {
        Some("application/octet-stream")
    } else {
        mime(path.as_ref())
    };
    let (Some(size), Some(mime)) = (first["size"].as_u64(), expected) else {
        return Ok(StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response());
    };
    if first["kind"] == "directory" || first["mime"].as_str() != Some(mime) {
        return Ok(StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response());
    }
    let etag = (!archive).then(|| validator(size, &first)).flatten();
    let mut out = Response::builder()
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_TYPE, mime)
        .header(header::VARY, VARY)
        .header("x-content-type-options", "nosniff");
    if let Some(etag) = &etag {
        out = out
            .header(header::ETAG, etag)
            .header(header::CACHE_CONTROL, REVALIDATE);
        if validators
            .iter()
            .any(|value| value.to_str().is_ok_and(|value| etag_matches(value, etag)))
        {
            return Ok(out.status(304).body(Body::empty()).unwrap());
        }
    } else {
        out = out.header(header::CACHE_CONTROL, NO_STORE);
    }
    if download {
        out = out.header(header::CONTENT_DISPOSITION, download_disposition(path));
    }
    let (start, end) = if let Some(requested) = requested {
        if let Some((start, end)) = requested.resolve(size) {
            out = out.status(206).header(
                header::CONTENT_RANGE,
                format!("bytes {start}-{}/{size}", end - 1),
            );
            (start, end)
        } else {
            return Ok(out
                .status(416)
                .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                .body(Body::empty())
                .unwrap());
        }
    } else {
        (0, size)
    };
    out = out.header(header::CONTENT_LENGTH, end - start);
    if head || start == end {
        return Ok(out.body(Body::empty()).unwrap());
    }
    legacy |= (options.stat_only == Some(true) && first["data"].is_string())
        || (offset != 0 && first["offset"].as_u64() == Some(0));
    let mut first = Some(first)
        .filter(|part| part["offset"].as_u64() == Some(start) && part["data"].is_string());
    let read = Arc::new(read);
    let payload = Arc::new(payload);
    let chunks = stream::iter((start..end).step_by(CHUNK as usize)).map(move |offset| {
        let length = CHUNK.min(end - offset);
        let initial = first.take();
        let etag = etag.clone();
        let options = if archive || legacy {
            ReadOptions::default()
        } else {
            ReadOptions {
                stat_only: None,
                chunk_limit: Some(length),
            }
        };
        let can_retry = !archive && !legacy;
        let read = Arc::clone(&read);
        let payload = Arc::clone(&payload);
        async move {
            let invalid = || io::Error::other("desktop media read failed");
            let part = if let Some(part) = initial {
                part
            } else {
                let (mut status, mut part) = read(request_payload(&payload, offset, options))
                    .await
                    .map_err(|_| invalid())?;
                if can_retry
                    && (status == 400
                        || (status == 200 && offset != 0 && part["offset"].as_u64() == Some(0)))
                {
                    let fallback = request_payload(&payload, offset, ReadOptions::default());
                    (status, part) = read(fallback).await.map_err(|_| invalid())?;
                }
                if status != 200 {
                    return Err(invalid());
                }
                part
            };
            if part["size"].as_u64() != Some(size)
                || part["offset"].as_u64() != Some(offset)
                || part["mime"].as_str() != Some(mime)
                || etag
                    .as_ref()
                    .is_some_and(|etag| validator(size, &part).as_ref() != Some(etag))
            {
                return Err(invalid());
            }
            let mut bytes = base64::engine::general_purpose::STANDARD
                .decode(part["data"].as_str().ok_or_else(invalid)?)
                .map_err(|_| invalid())?;
            if bytes.len() < length as usize || bytes.len() > CHUNK.min(size - offset) as usize {
                return Err(invalid());
            }
            bytes.truncate(length as usize);
            Ok(bytes)
        }
    });
    // Archive reads evict their cached ZIP on the last request.
    let chunks = chunks.buffered(if archive { 1 } else { PREFETCH });
    Ok(out.body(Body::from_stream(chunks)).unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use futures_util::{FutureExt, future::pending};
    use std::sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
    };

    #[test]
    fn head_and_revalidation_only_request_metadata() {
        let etag = weak_etag(10, "1.00000000").unwrap();
        for method in [Method::HEAD, Method::GET] {
            let mut headers = HeaderMap::new();
            headers.insert(header::RANGE, "bytes=6-8".parse().unwrap());
            let revalidate = method == Method::GET;
            if revalidate {
                headers.insert(header::IF_NONE_MATCH, etag[2..].parse().unwrap());
            }
            let response = serve(
                &headers,
                method,
                "clip.mp4",
                json!({}),
                |payload| async move {
                    assert_eq!(payload, json!({"offset":0,"operation":"stat"}));
                    Ok::<_, ()>((
                        200,
                        json!({"mime":"video/mp4","size":10,"kind":"video","mtimeMs":1000,"etag":weak_etag(10,"1.00000000")}),
                    ))
                },
                false,
            )
            .now_or_never()
            .unwrap()
            .unwrap();
            assert_eq!(response.headers()[header::ETAG], etag);
            assert_eq!(response.headers()[header::CACHE_CONTROL], REVALIDATE);
            if revalidate {
                assert_eq!(response.status(), 304);
                assert!(!response.headers().contains_key(header::CONTENT_LENGTH));
            } else {
                assert_eq!(response.status(), 206);
                assert_eq!(response.headers()[header::CONTENT_LENGTH], "3");
                assert_eq!(response.headers()[header::CONTENT_RANGE], "bytes 6-8/10");
            }
            assert!(
                to_bytes(response.into_body(), 0)
                    .now_or_never()
                    .unwrap()
                    .unwrap()
                    .is_empty()
            );
        }
    }

    #[test]
    fn legacy_head_uses_stat_without_a_data_read() {
        let calls = Mutex::new(Vec::new());
        let calls = Arc::new(calls);
        let recorded = calls.clone();
        let result = serve(
            &HeaderMap::new(),
            Method::HEAD,
            "clip.mp4",
            json!({"operation":null}),
            move |payload| {
                recorded.lock().unwrap().push(payload.clone());
                std::future::ready(Ok::<_, ()>(if payload["operation"] == "stat" {
                    (200, json!({"kind":"video","mime":"video/mp4","size":10}))
                } else {
                    assert_eq!(payload["stat_only"], true);
                    (
                        200,
                        json!({"kind":"video","mime":"video/mp4","size":10,"data":"YWJj"}),
                    )
                }))
            },
            false,
        )
        .now_or_never()
        .unwrap()
        .unwrap();
        assert_eq!(result.status(), 200);
        assert_eq!(result.headers()[header::CONTENT_LENGTH], "10");
        assert_eq!(result.headers()[header::VARY], VARY);
        assert_eq!(
            *calls.lock().unwrap(),
            [json!({"operation":"stat","offset":0})]
        );
    }

    #[test]
    fn range_headers_cover_empty_files_and_multiple_fields() {
        for (values, size, expected) in [
            (&["bytes=0-"][..], 0, 416),
            (&["bytes=-1"][..], 0, 416),
            (&["bytes=-0"][..], 10, 416),
            (&["bytes=0-1", "bytes=4-5"][..], 10, 200),
        ] {
            let mut headers = HeaderMap::new();
            for value in values {
                headers.append(header::RANGE, value.parse().unwrap());
            }
            let response = serve(
                &headers,
                Method::GET,
                "clip.mp4",
                json!({}),
                move |_| async move {
                    Ok::<_, ()>((200, json!({"size":size,"mime":"video/mp4","kind":"video"})))
                },
                false,
            )
            .now_or_never()
            .unwrap()
            .unwrap();
            assert_eq!(response.status(), expected);
            if expected == 416 {
                assert_eq!(
                    response.headers()[header::CONTENT_RANGE],
                    format!("bytes */{size}")
                );
            } else {
                assert!(!response.headers().contains_key(header::CONTENT_RANGE));
            }
        }
    }

    #[test]
    fn malformed_ranges_are_ignored_and_unsatisfiable_ranges_return_416() {
        for (value, status, offset) in [
            ("bytes=1-2,4-5", 200, 0),
            ("bytes=5-3", 200, 0),
            ("bytes=+1-2", 200, 0),
            ("bytes=10-", 416, 10),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(header::RANGE, value.parse().unwrap());
            let result = serve(
                &headers,
                Method::GET,
                "clip.mp4",
                json!({}),
                move |payload| async move {
                    assert_eq!(payload["offset"], offset);
                    Ok::<_, ()>((200, json!({"size":10,"mime":"video/mp4","offset":offset})))
                },
                false,
            )
            .now_or_never()
            .unwrap()
            .unwrap();
            assert_eq!(result.status(), status);
            if status == 416 {
                assert_eq!(result.headers()[header::CONTENT_RANGE], "bytes */10");
            }
        }
    }

    #[test]
    fn legacy_rejection_and_offset_zero_replies_recover_the_requested_range() {
        for reject in [false, true] {
            let requests = Arc::new(Mutex::new(Vec::new()));
            let recorded = requests.clone();
            let mut headers = HeaderMap::new();
            headers.insert(header::RANGE, "bytes=4-5".parse().unwrap());
            let response = serve(
                &headers,
                Method::GET,
                "clip.mp4",
                json!({}),
                move |payload| {
                    let mut calls = recorded.lock().unwrap();
                    calls.push(payload.clone());
                    let reply = if calls.len() == 1 && reject {
                        (400, json!({"detail":"unknown field"}))
                    } else if calls.len() == 1 || (reject && calls.len() == 2) {
                        (
                            200,
                            json!({"size":7,"offset":0,"mime":"video/mp4","data":"YWJjZGVmZw=="}),
                        )
                    } else {
                        (
                            200,
                            json!({"size":7,"offset":4,"mime":"video/mp4","data":"ZWZn"}),
                        )
                    };
                    std::future::ready(Ok::<_, ()>(reply))
                },
                false,
            )
            .now_or_never()
            .unwrap()
            .unwrap();
            assert_eq!(response.status(), 206);
            assert_eq!(response.headers()[header::CACHE_CONTROL], NO_STORE);
            assert_eq!(
                to_bytes(response.into_body(), 2)
                    .now_or_never()
                    .unwrap()
                    .unwrap(),
                &b"ef"[..]
            );
            let calls = requests.lock().unwrap();
            assert_eq!(calls[0], json!({"offset":4,"chunk_limit":2}));
            if reject {
                assert_eq!(calls[1], json!({"offset":0}));
            }
            assert_eq!(calls.last().unwrap()["offset"], 4);
        }
    }

    #[test]
    fn prefetch_buffers_out_of_order_replies_and_drops_pending_reads() {
        struct InFlight(Arc<AtomicUsize>);
        impl Drop for InFlight {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::SeqCst);
            }
        }
        let size = CHUNK * 6;
        let start = 17;
        let mut headers = HeaderMap::new();
        headers.insert(header::RANGE, format!("bytes={start}-").parse().unwrap());
        let active = Arc::new(AtomicUsize::new(0));
        let started = Arc::new(Mutex::new(Vec::new()));
        let finished = Arc::new(Mutex::new(Vec::new()));
        let release = Arc::new(Mutex::new((false, None::<std::task::Waker>)));
        let response = serve(
            &headers,
            Method::GET,
            "clip.mp4",
            json!({}),
            {
                let (active, started, finished, release) = (
                    active.clone(),
                    started.clone(),
                    finished.clone(),
                    release.clone(),
                );
                move |payload| {
                    let (active, started, finished, release) = (
                        active.clone(),
                        started.clone(),
                        finished.clone(),
                        release.clone(),
                    );
                    async move {
                        let offset = payload["offset"].as_u64().unwrap();
                        let index = (offset - start) / CHUNK;
                        active.fetch_add(1, Ordering::SeqCst);
                        let _flight = InFlight(active);
                        started.lock().unwrap().push(index);
                        if index == 1 {
                            std::future::poll_fn(|cx| {
                                let mut release = release.lock().unwrap();
                                if release.0 {
                                    std::task::Poll::Ready(())
                                } else {
                                    release.1 = Some(cx.waker().clone());
                                    std::task::Poll::Pending
                                }
                            })
                            .await;
                        } else if index >= 3 {
                            pending::<()>().await;
                        }
                        finished.lock().unwrap().push(index);
                        let length = payload["chunk_limit"].as_u64().unwrap();
                        let data = base64::engine::general_purpose::STANDARD
                            .encode(vec![index as u8; length as usize]);
                        Ok::<_, ()>((
                            200,
                            json!({"size":size,"offset":offset,"mime":"video/mp4","data":data}),
                        ))
                    }
                }
            },
            false,
        )
        .now_or_never()
        .unwrap()
        .unwrap();
        let mut body = response.into_body().into_data_stream();
        assert_eq!(body.next().now_or_never().unwrap().unwrap().unwrap()[0], 0);
        assert!(body.next().now_or_never().is_none());
        assert_eq!(*started.lock().unwrap(), [0, 1, 2, 3]);
        assert_eq!(*finished.lock().unwrap(), [0, 2]);
        assert_eq!(active.load(Ordering::SeqCst), 2);
        let waker = {
            let mut release = release.lock().unwrap();
            release.0 = true;
            release.1.take().unwrap()
        };
        waker.wake();
        assert_eq!(body.next().now_or_never().unwrap().unwrap().unwrap()[0], 1);
        assert_eq!(body.next().now_or_never().unwrap().unwrap().unwrap()[0], 2);
        assert!(body.next().now_or_never().is_none());
        assert_eq!(active.load(Ordering::SeqCst), PREFETCH);
        drop(body);
        assert_eq!(active.load(Ordering::SeqCst), 0);
    }
}
