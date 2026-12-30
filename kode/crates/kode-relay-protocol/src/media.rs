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

#[derive(Clone, Copy)]
pub enum ByteRange {
    From { start: u64, end: Option<u64> },
    Suffix(u64),
}

impl ByteRange {
    pub fn parse(value: &str) -> Option<Self> {
        let (unit, spec) = value.split_once('=')?;
        if !unit.eq_ignore_ascii_case("bytes") {
            return None;
        }
        let (start, end) = spec.split_once('-')?;
        if !start
            .bytes()
            .chain(end.bytes())
            .all(|byte| byte.is_ascii_digit())
        {
            return None;
        }
        if start.is_empty() {
            return Some(Self::Suffix(end.parse().ok()?));
        }
        let start = start.parse().ok()?;
        let end = if end.is_empty() {
            None
        } else {
            Some(end.parse().ok()?)
        };
        if end.is_some_and(|end| end < start) {
            return None;
        }
        Some(Self::From { start, end })
    }

    pub fn resolve(self, size: u64) -> Option<(u64, u64)> {
        let (start, end) = match self {
            Self::From { start, end } => (
                start,
                end.map_or(size, |end| end.saturating_add(1).min(size)),
            ),
            Self::Suffix(length) => (size.saturating_sub(length), size),
        };
        (start < end).then_some((start, end))
    }
}

/// Return the requested half-open byte interval, or None for an invalid range.
pub fn range(value: &str, size: u64) -> Option<(u64, u64)> {
    ByteRange::parse(value)?.resolve(size)
}

pub const REVALIDATE: &str = "private, max-age=0, must-revalidate";
pub const VARY: &str =
    "Authorization, X-Kode-Node-Id, X-Kode-Device, X-Kode-Device-Id, X-Kode-Worker-Id";
pub const NO_STORE: &str = "private, no-store";

/// Optional additions to the file preview setup payload. Legacy readers ignore
/// them, and legacy callers get the original full chunk.
#[derive(Clone, Copy, Debug, Default, serde::Deserialize, serde::Serialize)]
pub struct ReadOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stat_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_limit: Option<u64>,
}

impl ReadOptions {
    pub(crate) fn apply(self, payload: &mut serde_json::Value) {
        if let Some(stat_only) = self.stat_only {
            payload["stat_only"] = serde_json::json!(stat_only);
        }
        if let Some(chunk_limit) = self.chunk_limit {
            payload["chunk_limit"] = serde_json::json!(chunk_limit);
        }
    }
}

pub fn modified_time(metadata: &std::fs::Metadata) -> Option<std::time::Duration> {
    metadata
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
}

pub fn modified_stamp(metadata: &std::fs::Metadata) -> Option<String> {
    let duration = modified_time(metadata)?;
    Some(format!(
        "{:x}.{:08x}",
        duration.as_secs(),
        duration.subsec_nanos()
    ))
}

pub fn weak_etag(size: u64, mtime: &str) -> Option<String> {
    let (seconds, nanos) = mtime.split_once('.')?;
    u64::from_str_radix(seconds, 16).ok()?;
    if u32::from_str_radix(nanos, 16).ok()? >= 1_000_000_000 {
        return None;
    }
    Some(format!("W/\"{size:x}-{mtime}\""))
}

pub fn etag_matches(value: &str, etag: &str) -> bool {
    value.trim() == "*"
        || value.split(',').any(|candidate| {
            let candidate = candidate.trim();
            let candidate = candidate.strip_prefix("W/").unwrap_or(candidate);
            Some(candidate) == etag.strip_prefix("W/")
        })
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

#[cfg(feature = "media-http")]
mod http;
#[cfg(feature = "media-http")]
pub use http::serve;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn media_ranges_and_types() {
        for (value, size, expected) in [
            ("bytes=0-", 0, None),
            ("bytes=-1", 0, None),
            ("bytes=-0", 10, None),
            (
                "bytes=0-18446744073709551615",
                u64::MAX,
                Some((0, u64::MAX)),
            ),
            ("bytes=18446744073709551615-", u64::MAX, None),
            ("bytes=0-18446744073709551616", u64::MAX, None),
        ] {
            assert_eq!(range(value, size), expected, "{value}");
        }
        let vary: std::collections::HashSet<_> = VARY.split(", ").collect();
        assert_eq!(vary.len(), VARY.split(", ").count());
        for name in std::iter::once(crate::NODE_HEADER).chain(crate::LEGACY_NODE_HEADERS) {
            assert!(vary.contains(name), "{name}");
        }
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
