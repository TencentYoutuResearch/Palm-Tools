//! Read-only Cursor authentication shared by dashboard clients. Never log credentials.
use std::path::PathBuf;

use serde_json::{json, Value};

pub(crate) const ORIGIN: &str = "https://api2.cursor.sh";

pub(crate) enum Credential {
    AccessToken(String),
    ApiKey(String),
}

fn nonempty(value: &str) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_owned())
}

fn credential(token: Option<&str>, key: Option<&str>) -> Option<Credential> {
    token
        .and_then(nonempty)
        .map(Credential::AccessToken)
        .or_else(|| key.and_then(nonempty).map(Credential::ApiKey))
}

pub(crate) fn env_credential() -> Option<Credential> {
    credential(
        std::env::var("CURSOR_AUTH_TOKEN").ok().as_deref(),
        std::env::var("CURSOR_API_KEY").ok().as_deref(),
    )
}

pub(crate) async fn load_credentials() -> Option<Credential> {
    if let Some(value) = env_credential() {
        return Some(value);
    }
    let home = dirs::home_dir().map(|dir| dir.join(".cursor/auth.json"));
    let platform = if cfg!(target_os = "macos") {
        None
    } else {
        let name = if cfg!(windows) { "Cursor" } else { "cursor" };
        dirs::config_dir().map(|dir| dir.join(name).join("auth.json"))
    };
    local_credentials([platform, home].into_iter().flatten(), keychain()).await
}

async fn local_credentials(
    paths: impl IntoIterator<Item = PathBuf>,
    fallback: impl std::future::Future<Output = Option<Credential>>,
) -> Option<Credential> {
    for path in paths {
        match tokio::fs::symlink_metadata(&path).await {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Ok(meta) if meta.is_file() && meta.len() <= 64 * 1024 => {}
            _ => return None,
        }
        let auth: Value = serde_json::from_slice(&tokio::fs::read(path).await.ok()?).ok()?;
        // An explicit logout must stop both legacy-file and Keychain fallback.
        if auth["signedOut"] == true {
            return None;
        }
        if let Some(value) = credential(auth["accessToken"].as_str(), auth["apiKey"].as_str()) {
            return Some(value);
        }
    }
    fallback.await
}

#[cfg(not(target_os = "macos"))]
async fn keychain() -> Option<Credential> {
    None
}

#[cfg(target_os = "macos")]
async fn keychain() -> Option<Credential> {
    use std::{process::Stdio, time::Duration};

    tokio::time::timeout(Duration::from_secs(2), async {
        for service in ["cursor-access-token", "cursor-api-key"] {
            let output = tokio::process::Command::new("/usr/bin/security")
                .args([
                    "find-generic-password",
                    "-s",
                    service,
                    "-a",
                    "cursor-user",
                    "-w",
                ])
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .output()
                .await
                .ok()?;
            // Only errSecItemNotFound (-25300 modulo 256) permits a second lookup.
            if output.status.code() == Some(44) {
                continue;
            }
            if !output.status.success() {
                return None;
            }
            let value = nonempty(std::str::from_utf8(&output.stdout).ok()?)?;
            return Some(if service == "cursor-access-token" {
                Credential::AccessToken(value)
            } else {
                Credential::ApiKey(value)
            });
        }
        None
    })
    .await
    .ok()?
}

pub(crate) async fn resolve_cursor_access_token(
    client: &reqwest::Client,
    origin: &str,
    credential: &Credential,
) -> reqwest::Result<Option<String>> {
    match credential {
        Credential::AccessToken(token) => Ok(nonempty(token)),
        Credential::ApiKey(key) => {
            let response = client
                .post(format!("{origin}/auth/exchange_user_api_key"))
                .bearer_auth(key)
                .json(&json!({}))
                .send()
                .await?
                .error_for_status()?;
            if !response.status().is_success() {
                return Ok(None);
            }
            let data = response.json::<Value>().await?;
            Ok(data["accessToken"].as_str().and_then(nonempty))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn signed_out_stops_all_local_fallbacks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.json");
        std::fs::write(&path, r#"{"signedOut":true,"accessToken":"old"}"#).unwrap();
        let legacy = dir.path().join("legacy.json");
        std::fs::write(&legacy, r#"{"apiKey":"old"}"#).unwrap();
        let value =
            local_credentials([path, legacy], async { panic!("unexpected fallback") }).await;
        assert!(value.is_none());
    }

    #[tokio::test]
    async fn secret_store_marker_uses_keychain_fallback_unless_signed_out() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.json");
        std::fs::write(&path, r#"{"storedIn":"os-secret-store"}"#).unwrap();
        assert!(matches!(
            local_credentials([path.clone()], async {
                Some(Credential::AccessToken("fixture-keychain-token".into()))
            }).await,
            Some(Credential::AccessToken(token)) if token == "fixture-keychain-token"
        ));
        std::fs::write(&path, r#"{"storedIn":"os-secret-store","signedOut":true}"#).unwrap();
        assert!(local_credentials([path], async { panic!("unexpected Keychain query") }).await.is_none());
    }

    #[tokio::test]
    async fn credentials_ignore_blank_values_and_prefer_tokens() {
        assert!(matches!(
            credential(Some(" token "), Some("key")),
            Some(Credential::AccessToken(t)) if t == "token"
        ));
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.json");
        let fallback = async { Some(Credential::AccessToken("fallback".into())) };
        assert!(matches!(
            local_credentials([path.clone()], fallback).await,
            Some(Credential::AccessToken(t)) if t == "fallback"
        ));
        std::fs::write(&path, r#"{"accessToken":" ","apiKey":"key"}"#).unwrap();
        assert!(matches!(
            local_credentials([path], async { panic!("unexpected fallback") }).await,
            Some(Credential::ApiKey(k)) if k == "key"
        ));
    }
}
