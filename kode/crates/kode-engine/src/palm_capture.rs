//! Prepare the account relay's capture page. Native shells only host a scoped
//! webview; the network and validation logic is shared.
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use url::Url;

/// The capture page URL for a relay, rejecting anything but HTTPS (or
/// loopback HTTP in development).
pub fn capture_url(server_url: &str, app_id: &str, locale: &str) -> Result<Url, String> {
    let mut url =
        Url::parse(server_url.trim()).map_err(|_| "invalid account relay URL".to_string())?;
    let loopback = matches!(url.host_str(), Some("127.0.0.1" | "localhost"));
    if !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
        || url.host_str().is_none()
    {
        return Err("the account relay must use HTTPS".into());
    }
    if app_id.is_empty()
        || !app_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("the relay published an invalid palm app id".into());
    }
    url.set_path("/palm/capture");
    url.set_fragment(None);
    url.query_pairs_mut()
        .clear()
        .append_pair("mode", "recognition")
        .append_pair("app_id", app_id)
        .append_pair("lang", locale);
    Ok(url)
}

/// Decodes `kodepalm://result#<percent-encoded json>`.
pub fn parse_result(url: &Url) -> Option<Value> {
    if url.scheme() != "kodepalm" {
        return None;
    }
    let encoded = url.fragment()?;
    let decoded = percent_decode(encoded)?;
    serde_json::from_str::<Value>(&decoded)
        .ok()
        .filter(Value::is_object)
}

fn percent_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The loopback page lives for the lifetime of this lease.
pub struct CapturePage {
    pub url: Url,
    pub sdk_origin: String,
    server: tokio::task::JoinHandle<()>,
}
impl Drop for CapturePage {
    fn drop(&mut self) {
        self.server.abort();
    }
}
pub async fn prepare(
    server_url: &str,
    app_id: &str,
    sdk_origin: Option<&str>,
    locale: &str,
) -> Result<CapturePage, String> {
    let url = capture_url(server_url, app_id, locale)?;
    let html = fetch_page(&url).await?;
    let sdk_origin = sdk_origin
        .map(str::to_owned)
        .or_else(|| loader_url(&html))
        .and_then(|raw| Url::parse(&raw).ok())
        .filter(|sdk| {
            sdk.scheme() == "https"
                && sdk.host_str().is_some()
                && sdk.username().is_empty()
                && sdk.password().is_none()
        })
        .map(|sdk| sdk.origin().ascii_serialization())
        .ok_or("the palm page names no SDK origin")?;
    let (url, server) = serve_once(html, &url).await?;
    Ok(CapturePage {
        url,
        sdk_origin,
        server,
    })
}

#[derive(Default)]
pub struct CaptureManager {
    active: tokio::sync::Mutex<Option<(String, CapturePage)>>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureDescriptor {
    id: String,
    url: String,
    sdk_origin: String,
}

/// Called only by the trusted desktop host. Expiry also cleans up after a
/// shell crash; the capture result itself is delivered by the native window.
pub async fn prepare_palm_capture(
    host: crate::host::AppHandle,
    server_url: String,
    app_id: String,
    sdk_origin: Option<String>,
    locale: Option<String>,
) -> Result<CaptureDescriptor, String> {
    let manager = host.require::<CaptureManager>()?;
    let mut active = manager.active.lock().await;
    if active.is_some() {
        return Err("a palm scan is already open".into());
    }
    let page = prepare(
        &server_url,
        &app_id,
        sdk_origin.as_deref(),
        locale.as_deref().unwrap_or("zh-CN"),
    )
    .await?;
    let id = uuid::Uuid::new_v4().simple().to_string();
    let descriptor = CaptureDescriptor {
        id: id.clone(),
        url: page.url.to_string(),
        sdk_origin: page.sdk_origin.clone(),
    };
    *active = Some((id.clone(), page));
    drop(active);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(190)).await;
        let _ = finish_palm_capture(host, id).await;
    });
    Ok(descriptor)
}

pub async fn finish_palm_capture(host: crate::host::AppHandle, id: String) -> Result<(), String> {
    let manager = host.require::<CaptureManager>()?;
    let mut active = manager.active.lock().await;
    if active.as_ref().is_some_and(|(current, _)| current == &id) {
        active.take();
    }
    Ok(())
}

/// The SDK loader the relay wrote into the page (`var LOADER = '…'`).
fn loader_url(html: &str) -> Option<String> {
    let start = html.find("var LOADER = '")? + "var LOADER = '".len();
    let end = html[start..].find('\'')?;
    Some(html[start..start + end].to_string())
}

async fn fetch_page(url: &Url) -> Result<String, String> {
    let response = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|error| error.to_string())?
        .get(url.as_str())
        .send()
        .await
        .map_err(|error| format!("cannot reach the account relay: {error}"))?;
    if !response.status().is_success() {
        return Err(format!("the account relay returned {}", response.status()));
    }
    let html = response.text().await.map_err(|error| error.to_string())?;
    if !html.contains("PalmMobileManager") {
        return Err("the account relay did not return the palm page".into());
    }
    Ok(html)
}

/// Serves `html` for every GET on a fresh loopback port until aborted, and
/// returns the page URL with the original query.
async fn serve_once(
    html: String,
    original: &Url,
) -> Result<(Url, tokio::task::JoinHandle<()>), String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|error| format!("could not start the palm page: {error}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    let mut local =
        Url::parse(&format!("http://127.0.0.1:{port}/palm/capture")).expect("loopback url");
    local.set_query(original.query());
    let body = Arc::new(html);
    let server = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let body = body.clone();
            tokio::spawn(async move {
                let mut request = [0u8; 4096];
                let _ = stream.read(&mut request).await;
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    Ok((local, server))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_urls_require_tls_and_a_clean_app_id() {
        let url = capture_url("https://relay.example.com/x?y=1#z", "app_1", "en").unwrap();
        assert_eq!(
            url.as_str(),
            "https://relay.example.com/palm/capture?mode=recognition&app_id=app_1&lang=en"
        );
        assert!(capture_url("http://relay.example.com", "app_1", "en").is_err());
        assert!(capture_url("http://127.0.0.1:8080", "app_1", "en").is_ok());
        assert!(capture_url("https://relay.example.com", "app&x=1", "en").is_err());
    }

    #[test]
    fn results_come_only_from_the_kodepalm_scheme() {
        let json = r#"{"code":0,"data":{"sessionId":"s 1"}}"#;
        let encoded: String = json
            .bytes()
            .map(|b| {
                if b.is_ascii_alphanumeric() {
                    (b as char).to_string()
                } else {
                    format!("%{b:02X}")
                }
            })
            .collect();
        let url = Url::parse(&format!("kodepalm://result#{encoded}")).unwrap();
        assert_eq!(parse_result(&url).unwrap()["data"]["sessionId"], "s 1");
        let https = Url::parse(&format!("https://relay.example.com/#{encoded}")).unwrap();
        assert!(parse_result(&https).is_none());
        assert!(parse_result(&Url::parse("kodepalm://result#garbage").unwrap()).is_none());
    }

    #[tokio::test]
    async fn the_page_is_served_from_loopback_with_its_query() {
        let original =
            Url::parse("https://relay.example.com/palm/capture?mode=recognition&app_id=a").unwrap();
        let (local, server) = serve_once("<html>PalmMobileManager</html>".into(), &original)
            .await
            .unwrap();
        assert_eq!(local.host_str(), Some("127.0.0.1"));
        assert_eq!(local.query(), Some("mode=recognition&app_id=a"));
        let body = reqwest::get(local.as_str())
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(body, "<html>PalmMobileManager</html>");
        server.abort();
    }

    #[test]
    fn the_sdk_origin_is_read_from_the_page() {
        let html = "<script>var LOADER = 'https://palm.example.com/x/loader.js';</script>";
        assert_eq!(
            loader_url(html).as_deref(),
            Some("https://palm.example.com/x/loader.js")
        );
        assert_eq!(loader_url("<html></html>"), None);
    }
}
