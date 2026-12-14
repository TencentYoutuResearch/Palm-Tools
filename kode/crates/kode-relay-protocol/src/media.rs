//! Shared MIME and single byte-range handling for media responses.
pub fn mime(path: &std::path::Path) -> Option<&'static str> {
    Some(
        match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
            "mp4" => "video/mp4",
            "m4v" => "video/x-m4v",
            "mov" => "video/quicktime",
            "webm" => "video/webm",
            "mkv" => "video/x-matroska",
            "avi" => "video/x-msvideo",
            "3gp" => "video/3gpp",
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "bmp" => "image/bmp",
            "avif" => "image/avif",
            "heic" => "image/heic",
            "heif" => "image/heif",
            "mp3" => "audio/mpeg",
            "m4a" => "audio/mp4",
            "wav" => "audio/wav",
            "ogg" | "oga" => "audio/ogg",
            "flac" => "audio/flac",
            _ => return None,
        },
    )
}

/// Return the requested half-open byte interval, or None for an invalid range.
pub fn range(value: &str, size: u64) -> Option<(u64, u64)> {
    let (start, end) = value.strip_prefix("bytes=")?.split_once('-')?;
    if start.is_empty() {
        let length = end.parse::<u64>().ok()?;
        return (length > 0 && size > 0).then(|| (size.saturating_sub(length), size));
    }
    let start = start.parse::<u64>().ok()?;
    let end = if end.is_empty() {
        size
    } else {
        end.parse::<u64>().ok()?.saturating_add(1).min(size)
    };
    (start < end).then_some((start, end))
}

/// RFC 5987 filename for downloads returned from a workspace.
pub fn download_disposition(path: &str) -> String {
    use std::fmt::Write as _;
    let filename = path.rsplit(['/', '\\']).next().unwrap_or_default();
    let mut encoded = String::new();
    for byte in filename.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_') {
            encoded.push(char::from(byte));
        } else {
            write!(encoded, "%{byte:02X}").unwrap();
        }
    }
    format!("attachment; filename*=UTF-8''{encoded}")
}

/// Convert bounded desktop replies into a backpressured HTTP body.
#[cfg(feature = "media-http")]
pub fn stream<F, Fut>(
    headers: &axum::http::HeaderMap,
    path: &str,
    first: serde_json::Value,
    read: F,
    download: bool,
) -> axum::response::Response
where
    F: FnMut(u64) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = std::io::Result<(u16, serde_json::Value)>> + Send,
{
    use axum::{
        body::Body,
        http::{StatusCode, header},
        response::{IntoResponse, Response},
    };
    let expected = if download {
        Some("application/octet-stream")
    } else {
        mime(path.as_ref())
    };
    let (Some(size), Some(mime)) = (first["size"].as_u64(), expected) else {
        return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
    };
    if first["mime"].as_str() != Some(mime) {
        return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
    }
    let mut out = Response::builder()
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "private, no-store")
        .header("x-content-type-options", "nosniff");
    if download {
        out = out.header(header::CONTENT_DISPOSITION, download_disposition(path));
    }
    let (start, end) = if let Some(value) = headers.get(header::RANGE) {
        match value.to_str().ok().and_then(|value| range(value, size)) {
            Some((start, end)) => {
                out = out.status(206).header(
                    header::CONTENT_RANGE,
                    format!("bytes {start}-{}/{size}", end - 1),
                );
                (start, end)
            }
            None => {
                return out
                    .status(416)
                    .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                    .body(Body::empty())
                    .unwrap();
            }
        }
    } else {
        (0, size)
    };
    let stream = futures_util::stream::try_unfold(
        (start, Some(first), read),
        move |(offset, first, mut read)| async move {
            use base64::Engine;
            let invalid = || std::io::Error::other("desktop media read failed");
            if offset >= end {
                return Ok(None);
            }
            let part = match first.filter(|_| offset == 0) {
                Some(part) => part,
                None => {
                    let (status, part) = read(offset).await?;
                    if status != 200 {
                        return Err(invalid());
                    }
                    part
                }
            };
            if part["size"].as_u64() != Some(size)
                || part["offset"].as_u64() != Some(offset)
                || part["mime"].as_str() != Some(mime)
            {
                return Err(invalid());
            }
            let mut bytes = base64::engine::general_purpose::STANDARD
                .decode(part["data"].as_str().ok_or_else(invalid)?)
                .map_err(|_| invalid())?;
            if bytes.is_empty()
                || bytes.len() > (crate::IMAGE_CHUNK_BYTES as u64).min(size - offset) as usize
            {
                return Err(invalid());
            }
            bytes.truncate((end - offset).min(bytes.len() as u64) as usize);
            let next = offset + bytes.len() as u64;
            Ok(Some((bytes, (next, None, read))))
        },
    );
    out.header(header::CONTENT_LENGTH, end - start)
        .body(Body::from_stream(stream))
        .unwrap()
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn media_ranges_and_types() {
        assert_eq!(range("bytes=3-5", 10), Some((3, 6)));
        assert_eq!(range("bytes=3-", 10), Some((3, 10)));
        assert_eq!(range("bytes=-3", 10), Some((7, 10)));
        assert_eq!(range("bytes=10-", 10), None);
        assert_eq!(range("bytes=1-2,4-5", 10), None);
        assert_eq!(range("bytes=-1", 0), None);
        assert_eq!(mime("clip.MOV".as_ref()), Some("video/quicktime"));
        assert_eq!(mime("page.html".as_ref()), None);
    }
}
