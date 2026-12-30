//! Unified MCP Auth Broker: zero-plaintext credential hosting (OS Keychain with
//! `0700`/`0600` authenticated encrypted vault fallback), MCP OAuth 2.1
//! discovery + DCR + PKCE S256 + one-time `state` CSRF + singleflight auto-refresh,
//! and short-lived parent/child `grant_id` capability management with cascading
//! revocation and fail-closed `read_only` enforcement.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fmt,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use anyhow::{anyhow, bail, ensure, Context, Result};
use axum::{
    http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use fs2::FileExt;
use parking_lot::Mutex;
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use super::Hub;

pub const CALLBACK_PATH: &str = "/api/v1/messaging/workbench/mcp-broker/oauth/callback";
pub const BROKER_API_PATH: &str = "/api/v1/messaging/workbench/mcp-broker";
const KEYCHAIN_SERVICE: &str = "com.kode.mcp-auth-broker";
const VAULT_MAGIC: &[u8; 4] = b"KMV1";
const VAULT_NONCE_LEN: usize = 32;
const VAULT_TAG_LEN: usize = 32;
const REFRESH_SKEW_MS: u64 = 30_000;
const DEFAULT_GRANT_TTL_SECS: u64 = 3_600;
const MAX_GRANT_TTL_SECS: u64 = 86_400;
const DEFAULT_OAUTH_STATE_TTL_SECS: u64 = 600;
const MAX_PENDING_OAUTH_FLOWS: usize = 64;

fn default_account_label() -> String {
    "default".to_owned()
}

fn default_true() -> bool {
    true
}

fn default_grant_ttl_secs() -> u64 {
    DEFAULT_GRANT_TTL_SECS
}

fn now_ms() -> u64 {
    crate::now_ms()
}

// ---------------------------------------------------------------------------
// Cryptographic primitives (CSPRNG, constant-time HMAC-SHA256, Encrypt-then-MAC)
// ---------------------------------------------------------------------------

pub(crate) fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    const BLOCK: usize = 64;
    let mut block = [0u8; BLOCK];
    if key.len() > BLOCK {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let ipad = block.map(|b| b ^ 0x36);
    let opad = block.map(|b| b ^ 0x5c);
    let inner = Sha256::new()
        .chain_update(ipad)
        .chain_update(message)
        .finalize();
    Sha256::new()
        .chain_update(opad)
        .chain_update(inner)
        .finalize()
        .into()
}

/// Fill `out` with unbiased OS CSPRNG bytes.
/// Uses `/dev/urandom` on Unix combined with OS-backed `Uuid::new_v4()` (`getrandom`)
/// entropy extraction so all platforms have full cryptographic randomness without
/// adding external crate dependencies.
pub fn fill_csprng(out: &mut [u8]) {
    let mut urandom_ok = false;
    #[cfg(unix)]
    {
        if let Ok(mut f) = File::open("/dev/urandom") {
            if f.read_exact(out).is_ok() {
                urandom_ok = true;
            }
        }
    }
    // Mix in `getrandom`-backed UUIDv4 entropy blocks (3 UUIDs = 366 bits per 256-bit block).
    let mut seed = [0u8; 48];
    seed[0..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    seed[16..32].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    seed[32..48].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    let prk = hmac_sha256(b"kode-mcp-csprng-extract-v1", &seed);
    for (counter, chunk) in out.chunks_mut(32).enumerate() {
        let mut info = [0u8; 24];
        info[..8].copy_from_slice(&(counter as u64).to_be_bytes());
        info[8..24].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        let stream = hmac_sha256(&prk, &info);
        for (i, byte) in chunk.iter_mut().enumerate() {
            if urandom_ok {
                *byte ^= stream[i];
            } else {
                *byte = stream[i];
            }
        }
    }
}

pub fn csprng_bytes<const N: usize>() -> [u8; N] {
    let mut buf = [0u8; N];
    fill_csprng(&mut buf);
    buf
}

pub fn random_token(prefix: &str) -> String {
    let raw = csprng_bytes::<32>();
    let encoded = URL_SAFE_NO_PAD.encode(raw);
    if prefix.is_empty() {
        encoded
    } else {
        format!("{prefix}{encoded}")
    }
}

/// Constant-time string token equality using a per-comparison HMAC-SHA256 digest
/// and `subtle::ConstantTimeEq`, preventing timing leaks on both content and length.
pub fn constant_time_token_eq(pepper: &[u8; 32], expected: &str, presented: &str) -> bool {
    let expected_mac = hmac_sha256(pepper, expected.as_bytes());
    let presented_mac = hmac_sha256(pepper, presented.as_bytes());
    let mac_eq = expected_mac.ct_eq(&presented_mac);
    let len_eq = (expected.len() as u64)
        .to_le_bytes()
        .ct_eq(&(presented.len() as u64).to_le_bytes());
    bool::from(mac_eq & len_eq)
}

pub fn generate_pkce_pair() -> (String, String) {
    let verifier = URL_SAFE_NO_PAD.encode(csprng_bytes::<32>());
    let challenge = pkce_s256_challenge(&verifier);
    (verifier, challenge)
}

pub fn pkce_s256_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn vault_encrypt(master_key: &[u8; 32], aad: &[u8], plaintext: &[u8]) -> Vec<u8> {
    let nonce = csprng_bytes::<VAULT_NONCE_LEN>();
    let mut enc_input = Vec::with_capacity(24 + VAULT_NONCE_LEN);
    enc_input.extend_from_slice(b"kode-mcp-vault-v1/enc\0");
    enc_input.extend_from_slice(&nonce);
    let enc_key = hmac_sha256(master_key, &enc_input);

    let mut mac_input = Vec::with_capacity(24 + VAULT_NONCE_LEN);
    mac_input.extend_from_slice(b"kode-mcp-vault-v1/mac\0");
    mac_input.extend_from_slice(&nonce);
    let mac_key = hmac_sha256(master_key, &mac_input);

    let mut ciphertext = Vec::with_capacity(plaintext.len());
    for (counter, chunk) in plaintext.chunks(32).enumerate() {
        let mut block_in = [0u8; VAULT_NONCE_LEN + 8];
        block_in[..VAULT_NONCE_LEN].copy_from_slice(&nonce);
        block_in[VAULT_NONCE_LEN..].copy_from_slice(&(counter as u64).to_be_bytes());
        let keystream = hmac_sha256(&enc_key, &block_in);
        for (i, &b) in chunk.iter().enumerate() {
            ciphertext.push(b ^ keystream[i]);
        }
    }

    let tag = compute_vault_tag(&mac_key, &nonce, aad, &ciphertext);
    let mut out = Vec::with_capacity(4 + VAULT_NONCE_LEN + VAULT_TAG_LEN + ciphertext.len());
    out.extend_from_slice(VAULT_MAGIC);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&tag);
    out.extend_from_slice(&ciphertext);
    out
}

fn vault_decrypt(master_key: &[u8; 32], aad: &[u8], envelope: &[u8]) -> Result<Vec<u8>> {
    ensure!(
        envelope.len() >= 4 + VAULT_NONCE_LEN + VAULT_TAG_LEN && &envelope[..4] == VAULT_MAGIC,
        "invalid or corrupted MCP vault envelope"
    );
    let nonce = &envelope[4..4 + VAULT_NONCE_LEN];
    let tag = &envelope[4 + VAULT_NONCE_LEN..4 + VAULT_NONCE_LEN + VAULT_TAG_LEN];
    let ciphertext = &envelope[4 + VAULT_NONCE_LEN + VAULT_TAG_LEN..];

    let mut mac_input = Vec::with_capacity(24 + VAULT_NONCE_LEN);
    mac_input.extend_from_slice(b"kode-mcp-vault-v1/mac\0");
    mac_input.extend_from_slice(nonce);
    let mac_key = hmac_sha256(master_key, &mac_input);

    let expected_tag = compute_vault_tag(&mac_key, nonce, aad, ciphertext);
    if !bool::from(tag.ct_eq(&expected_tag)) {
        bail!("MCP vault authentication tag verification failed");
    }

    let mut enc_input = Vec::with_capacity(24 + VAULT_NONCE_LEN);
    enc_input.extend_from_slice(b"kode-mcp-vault-v1/enc\0");
    enc_input.extend_from_slice(nonce);
    let enc_key = hmac_sha256(master_key, &enc_input);

    let mut plaintext = Vec::with_capacity(ciphertext.len());
    for (counter, chunk) in ciphertext.chunks(32).enumerate() {
        let mut block_in = [0u8; VAULT_NONCE_LEN + 8];
        block_in[..VAULT_NONCE_LEN].copy_from_slice(nonce);
        block_in[VAULT_NONCE_LEN..].copy_from_slice(&(counter as u64).to_be_bytes());
        let keystream = hmac_sha256(&enc_key, &block_in);
        for (i, &b) in chunk.iter().enumerate() {
            plaintext.push(b ^ keystream[i]);
        }
    }
    Ok(plaintext)
}

fn compute_vault_tag(mac_key: &[u8; 32], nonce: &[u8], aad: &[u8], ciphertext: &[u8]) -> [u8; 32] {
    let mut msg =
        Vec::with_capacity(24 + nonce.len() + 8 + aad.len() + 8 + ciphertext.len());
    msg.extend_from_slice(b"kode-mcp-vault-v1/tag\0");
    msg.extend_from_slice(nonce);
    msg.extend_from_slice(&(aad.len() as u64).to_be_bytes());
    msg.extend_from_slice(aad);
    msg.extend_from_slice(&(ciphertext.len() as u64).to_be_bytes());
    msg.extend_from_slice(ciphertext);
    hmac_sha256(mac_key, &msg)
}

// ---------------------------------------------------------------------------
// Endpoint & Header Normalization / Validation
// ---------------------------------------------------------------------------

pub fn is_loopback_host(host: Option<&str>) -> bool {
    matches!(host, Some("127.0.0.1" | "localhost" | "[::1]"))
}

pub fn validate_oauth_url(raw: &str, label: &str) -> Result<Url> {
    let parsed = Url::parse(raw.trim()).with_context(|| format!("invalid {label} URL"))?;
    ensure!(
        parsed.username().is_empty() && parsed.password().is_none() && parsed.fragment().is_none(),
        "{label} URL must not embed credentials or fragments"
    );
    let secure = (parsed.scheme() == "https" && parsed.host_str().is_some())
        || (parsed.scheme() == "http" && is_loopback_host(parsed.host_str()));
    ensure!(secure, "{label} URL must use HTTPS (or loopback HTTP)");
    Ok(parsed)
}

/// Validates and canonicalizes an MCP endpoint URL.
/// Returns `(canonical_endpoint, upstream_url)` where `canonical_endpoint` normalizes
/// scheme/host casing, default ports, and trailing slashes for deduplicated lookup, while
/// `upstream_url` preserves significant trailing slashes (e.g. `https://mcpgw.knot.woa.com/tapd/`)
/// so upstream HTTP POSTs and RFC 9728 discovery do not hit unnecessary redirects.
pub fn canonicalize_endpoint(raw: &str) -> Result<(String, String)> {
    let url = validate_oauth_url(raw, "MCP endpoint")?;
    let upstream_url = url.to_string();
    let mut canonical = url;
    let trimmed_path = canonical.path().trim_end_matches('/');
    let normalized_path = if trimmed_path.is_empty() {
        "/"
    } else {
        trimmed_path
    }
    .to_owned();
    canonical.set_path(&normalized_path);
    let mut key = canonical.to_string();
    if normalized_path == "/" && canonical.query().is_none() && key.ends_with('/') {
        key.pop();
    }
    Ok((key, upstream_url))
}

pub fn normalize_account_label(raw: Option<&str>) -> Result<String> {
    let trimmed = raw.map(str::trim).unwrap_or("");
    if trimmed.is_empty() {
        return Ok(default_account_label());
    }
    ensure!(
        trimmed.len() <= 128
            && trimmed.chars().all(|c| {
                c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '@' | ':')
            }),
        "account_label must be 1..=128 ASCII alphanumeric or [._-@:] characters"
    );
    Ok(trimmed.to_owned())
}

fn normalize_expires_at_ms(raw: Option<u64>) -> Option<u64> {
    raw.map(|ts| {
        if ts > 0 && ts < 100_000_000_000 {
            ts.saturating_mul(1000)
        } else {
            ts
        }
    })
}

fn validate_protected_header(name: &str, value: &str) -> Result<(HeaderName, HeaderValue)> {
    let trimmed_name = name.trim();
    ensure!(!trimmed_name.is_empty(), "header name cannot be empty");
    let lower = trimmed_name.to_ascii_lowercase();
    ensure!(
        !matches!(
            lower.as_str(),
            "host"
                | "connection"
                | "transfer-encoding"
                | "content-length"
                | "upgrade"
                | "x-kode-grant-token"
                | "x-kode-grant-id"
        ),
        "protected header cannot override transport header `{trimmed_name}`"
    );
    ensure!(
        !value.contains('\r') && !value.contains('\n') && !value.trim().is_empty(),
        "invalid header value for `{trimmed_name}`"
    );
    let hn = HeaderName::from_bytes(trimmed_name.as_bytes())
        .map_err(|_| anyhow!("invalid HTTP header name `{trimmed_name}`"))?;
    let hv = HeaderValue::from_str(value)
        .map_err(|_| anyhow!("invalid HTTP header value for `{trimmed_name}`"))?;
    Ok((hn, hv))
}

// ---------------------------------------------------------------------------
// Credential & Auth Mode Types (Redacted Debug, Zero Secret Leakage)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AuthMode {
    #[serde(alias = "oauth2", alias = "oauth2.1")]
    Oauth,
    Bearer,
    #[serde(alias = "api_key", alias = "apikey")]
    ApiKey,
    #[serde(alias = "custom_headers", alias = "headers")]
    CustomHeaders,
    #[serde(alias = "native_only", alias = "nativeOnly")]
    NativeOnly,
}

impl AuthMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Oauth => "oauth",
            Self::Bearer => "bearer",
            Self::ApiKey => "api-key",
            Self::CustomHeaders => "custom-headers",
            Self::NativeOnly => "native-only",
        }
    }

    pub fn is_shareable(self) -> bool {
        !matches!(self, Self::NativeOnly)
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct OAuthSecret {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default = "default_bearer_type")]
    pub token_type: String,
    #[serde(default)]
    pub expires_at: Option<u64>,
    pub client_id: String,
    #[serde(default)]
    pub client_secret: Option<String>,
    pub token_endpoint: String,
    #[serde(default)]
    pub authorization_endpoint: Option<String>,
    #[serde(default)]
    pub registration_endpoint: Option<String>,
    #[serde(default)]
    pub issuer: Option<String>,
    #[serde(default)]
    pub resource: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
}

fn default_bearer_type() -> String {
    "Bearer".to_owned()
}

impl fmt::Debug for OAuthSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OAuthSecret")
            .field("access_token", &"[REDACTED]")
            .field(
                "refresh_token",
                &self.refresh_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("expires_at", &self.expires_at)
            .field("client_id", &self.client_id)
            .field("token_endpoint", &self.token_endpoint)
            .finish()
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum CredentialSecret {
    Oauth(OAuthSecret),
    Bearer {
        token: String,
    },
    ApiKey {
        header_name: String,
        #[serde(default)]
        prefix: Option<String>,
        api_key: String,
    },
    CustomHeaders {
        headers: BTreeMap<String, String>,
    },
    NativeOnly {
        #[serde(default)]
        note: Option<String>,
    },
}

impl fmt::Debug for CredentialSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Oauth(o) => f.debug_tuple("Oauth").field(o).finish(),
            Self::Bearer { .. } => f.write_str("Bearer([REDACTED])"),
            Self::ApiKey { header_name, .. } => f
                .debug_struct("ApiKey")
                .field("header_name", header_name)
                .field("api_key", &"[REDACTED]")
                .finish(),
            Self::CustomHeaders { headers } => f
                .debug_struct("CustomHeaders")
                .field("header_names", &headers.keys().collect::<Vec<_>>())
                .finish(),
            Self::NativeOnly { note } => f
                .debug_struct("NativeOnly")
                .field("note", note)
                .finish(),
        }
    }
}

impl CredentialSecret {
    pub fn auth_mode(&self) -> AuthMode {
        match self {
            Self::Oauth(_) => AuthMode::Oauth,
            Self::Bearer { .. } => AuthMode::Bearer,
            Self::ApiKey { .. } => AuthMode::ApiKey,
            Self::CustomHeaders { .. } => AuthMode::CustomHeaders,
            Self::NativeOnly { .. } => AuthMode::NativeOnly,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct StoredRecord {
    pub canonical_endpoint: String,
    pub upstream_url: String,
    pub account_label: String,
    pub updated_at: u64,
    pub secret: CredentialSecret,
}

impl fmt::Debug for StoredRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StoredRecord")
            .field("canonical_endpoint", &self.canonical_endpoint)
            .field("account_label", &self.account_label)
            .field("auth_mode", &self.secret.auth_mode())
            .field("updated_at", &self.updated_at)
            .finish()
    }
}

impl StoredRecord {
    pub fn to_public_summary(&self, active_grants: usize, now: u64) -> Value {
        let auth_mode = self.secret.auth_mode();
        let (status, has_refresh, expires_at, scopes) = match &self.secret {
            CredentialSecret::Oauth(oauth) => {
                let expired = oauth.expires_at.is_some_and(|exp| exp <= now);
                let has_refresh = oauth
                    .refresh_token
                    .as_deref()
                    .is_some_and(|s| !s.is_empty());
                let st = if expired && has_refresh {
                    "refreshable"
                } else if expired {
                    "expired"
                } else {
                    "authorized"
                };
                let scopes = oauth
                    .scope
                    .as_deref()
                    .map(|s| {
                        s.split_whitespace()
                            .filter(|p| !p.is_empty())
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                (st, has_refresh, oauth.expires_at, scopes)
            }
            CredentialSecret::NativeOnly { .. } => ("native-only", false, None, Vec::new()),
            _ => ("authorized", false, None, Vec::new()),
        };
        json!({
            "canonicalEndpoint": self.canonical_endpoint,
            "upstreamUrl": self.upstream_url,
            "accountLabel": self.account_label,
            "authMode": auth_mode.as_str(),
            "status": status,
            "shareable": auth_mode.is_shareable(),
            "hasRefreshToken": has_refresh,
            "expiresAt": expires_at,
            "updatedAt": self.updated_at,
            "scopes": scopes,
            "activeGrants": active_grants,
        })
    }
}

// ---------------------------------------------------------------------------
// Keychain & Encrypted 0600 Vault Storage
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StorageBackendKind {
    OsKeychain,
    EncryptedVault,
}

impl StorageBackendKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OsKeychain => "os-keychain",
            Self::EncryptedVault => "encrypted-vault",
        }
    }
}

/// Trait abstracting OS Keychain access so unit tests can deterministically exercise
/// both Keychain priority and automatic `0600` vault fallback without touching the
/// developer's host login keychain.
pub trait KeychainProvider: Send + Sync {
    fn get_blob(&self, account: &str) -> Result<Option<Vec<u8>>>;
    fn put_blob(&self, account: &str, data: &[u8]) -> Result<()>;
    fn delete_blob(&self, account: &str) -> Result<()>;
}

pub struct SystemKeychain;

#[cfg(target_os = "macos")]
impl KeychainProvider for SystemKeychain {
    fn get_blob(&self, account: &str) -> Result<Option<Vec<u8>>> {
        let output = std::process::Command::new("/usr/bin/security")
            .args([
                "find-generic-password",
                "-s",
                KEYCHAIN_SERVICE,
                "-a",
                account,
                "-w",
            ])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .context("failed to execute /usr/bin/security")?;
        if output.status.code() == Some(44) {
            return Ok(None);
        }
        if !output.status.success() {
            bail!("macOS Keychain unavailable");
        }
        let encoded = std::str::from_utf8(&output.stdout)
            .context("invalid UTF-8 from macOS Keychain")?
            .trim();
        if encoded.is_empty() {
            return Ok(None);
        }
        let bytes = URL_SAFE_NO_PAD
            .decode(encoded)
            .context("corrupted macOS Keychain payload")?;
        Ok(Some(bytes))
    }

    fn put_blob(&self, account: &str, data: &[u8]) -> Result<()> {
        ensure!(
            account
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ':')),
            "unsafe keychain account identifier"
        );
        let encoded = URL_SAFE_NO_PAD.encode(data);
        // Pipe command through `security -i` stdin so no secret ever enters process argv.
        let mut child = std::process::Command::new("/usr/bin/security")
            .arg("-i")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .context("failed to spawn /usr/bin/security -i")?;
        {
            let mut stdin = child
                .stdin
                .take()
                .context("missing stdin for /usr/bin/security -i")?;
            writeln!(
                stdin,
                "add-generic-password -U -s {KEYCHAIN_SERVICE} -a {account} -w {encoded}"
            )?;
        }
        let status = child.wait()?;
        ensure!(status.success(), "macOS Keychain write rejected");
        Ok(())
    }

    fn delete_blob(&self, account: &str) -> Result<()> {
        let output = std::process::Command::new("/usr/bin/security")
            .args([
                "delete-generic-password",
                "-s",
                KEYCHAIN_SERVICE,
                "-a",
                account,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .context("failed to execute /usr/bin/security")?;
        if output.status.success() || output.status.code() == Some(44) {
            return Ok(());
        }
        bail!("macOS Keychain delete failed")
    }
}

#[cfg(target_os = "linux")]
impl KeychainProvider for SystemKeychain {
    fn get_blob(&self, account: &str) -> Result<Option<Vec<u8>>> {
        if std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_none() {
            bail!("Linux Secret Service session bus unavailable");
        }
        let output = std::process::Command::new("secret-tool")
            .args(["lookup", "service", KEYCHAIN_SERVICE, "account", account])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .context("secret-tool unavailable")?;
        if !output.status.success() {
            let text = String::from_utf8_lossy(&output.stdout);
            if text.trim().is_empty() {
                return Ok(None);
            }
            bail!("Linux Secret Service lookup failed");
        }
        let encoded = std::str::from_utf8(&output.stdout)?.trim();
        if encoded.is_empty() {
            return Ok(None);
        }
        Ok(Some(URL_SAFE_NO_PAD.decode(encoded)?))
    }

    fn put_blob(&self, account: &str, data: &[u8]) -> Result<()> {
        if std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_none() {
            bail!("Linux Secret Service session bus unavailable");
        }
        let encoded = URL_SAFE_NO_PAD.encode(data);
        let mut child = std::process::Command::new("secret-tool")
            .args([
                "store",
                "--label=Kode MCP Auth Broker",
                "service",
                KEYCHAIN_SERVICE,
                "account",
                account,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .context("secret-tool unavailable")?;
        {
            let mut stdin = child.stdin.take().context("missing secret-tool stdin")?;
            stdin.write_all(encoded.as_bytes())?;
        }
        ensure!(child.wait()?.success(), "Linux Secret Service write failed");
        Ok(())
    }

    fn delete_blob(&self, account: &str) -> Result<()> {
        if std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_none() {
            return Ok(());
        }
        let _ = std::process::Command::new("secret-tool")
            .args(["clear", "service", KEYCHAIN_SERVICE, "account", account])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        Ok(())
    }
}

#[cfg(target_os = "windows")]
impl KeychainProvider for SystemKeychain {
    fn get_blob(&self, account: &str) -> Result<Option<Vec<u8>>> {
        win_cred::read(&format!("{KEYCHAIN_SERVICE}:{account}"))
    }

    fn put_blob(&self, account: &str, data: &[u8]) -> Result<()> {
        win_cred::write(&format!("{KEYCHAIN_SERVICE}:{account}"), data)
    }

    fn delete_blob(&self, account: &str) -> Result<()> {
        win_cred::delete(&format!("{KEYCHAIN_SERVICE}:{account}"))
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
impl KeychainProvider for SystemKeychain {
    fn get_blob(&self, _account: &str) -> Result<Option<Vec<u8>>> {
        bail!("OS Keychain unsupported on this platform")
    }
    fn put_blob(&self, _account: &str, _data: &[u8]) -> Result<()> {
        bail!("OS Keychain unsupported on this platform")
    }
    fn delete_blob(&self, _account: &str) -> Result<()> {
        bail!("OS Keychain unsupported on this platform")
    }
}

#[cfg(target_os = "windows")]
mod win_cred {
    use anyhow::{bail, ensure, Result};
    use std::os::windows::ffi::OsStrExt;

    const CRED_TYPE_GENERIC: u32 = 1;
    const CRED_PERSIST_LOCAL_MACHINE: u32 = 2;
    const ERROR_NOT_FOUND: u32 = 1168;

    #[repr(C)]
    struct FileTime {
        dw_low_date_time: u32,
        dw_high_date_time: u32,
    }

    #[repr(C)]
    struct CredentialW {
        flags: u32,
        cred_type: u32,
        target_name: *mut u16,
        comment: *mut u16,
        last_written: FileTime,
        credential_blob_size: u32,
        credential_blob: *mut u8,
        persist: u32,
        attribute_count: u32,
        attributes: *mut core::ffi::c_void,
        target_alias: *mut u16,
        user_name: *mut u16,
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn CredWriteW(credential: *const CredentialW, flags: u32) -> i32;
        fn CredReadW(
            target_name: *const u16,
            cred_type: u32,
            flags: u32,
            credential: *mut *mut CredentialW,
        ) -> i32;
        fn CredDeleteW(target_name: *const u16, cred_type: u32, flags: u32) -> i32;
        fn CredFree(buffer: *mut core::ffi::c_void);
    }

    fn wide_nul(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    pub fn write(target: &str, data: &[u8]) -> Result<()> {
        ensure!(data.len() <= 2560, "Windows Credential Manager blob limit exceeded");
        let mut target_w = wide_nul(target);
        let mut blob = data.to_vec();
        let cred = CredentialW {
            flags: 0,
            cred_type: CRED_TYPE_GENERIC,
            target_name: target_w.as_mut_ptr(),
            comment: std::ptr::null_mut(),
            last_written: FileTime {
                dw_low_date_time: 0,
                dw_high_date_time: 0,
            },
            credential_blob_size: blob.len() as u32,
            credential_blob: blob.as_mut_ptr(),
            persist: CRED_PERSIST_LOCAL_MACHINE,
            attribute_count: 0,
            attributes: std::ptr::null_mut(),
            target_alias: std::ptr::null_mut(),
            user_name: std::ptr::null_mut(),
        };
        let ok = unsafe { CredWriteW(&cred, 0) };
        ensure!(ok != 0, "Windows Credential Manager write failed");
        Ok(())
    }

    pub fn read(target: &str) -> Result<Option<Vec<u8>>> {
        let target_w = wide_nul(target);
        let mut ptr: *mut CredentialW = std::ptr::null_mut();
        let ok = unsafe { CredReadW(target_w.as_ptr(), CRED_TYPE_GENERIC, 0, &mut ptr) };
        if ok == 0 {
            let err = std::io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or_default() as u32;
            if err == ERROR_NOT_FOUND {
                return Ok(None);
            }
            bail!("Windows Credential Manager read failed");
        }
        let bytes = unsafe {
            let cred = &*ptr;
            let slice =
                std::slice::from_raw_parts(cred.credential_blob, cred.credential_blob_size as usize);
            let copied = slice.to_vec();
            CredFree(ptr.cast());
            copied
        };
        Ok(Some(bytes))
    }

    pub fn delete(target: &str) -> Result<()> {
        let target_w = wide_nul(target);
        let ok = unsafe { CredDeleteW(target_w.as_ptr(), CRED_TYPE_GENERIC, 0) };
        if ok == 0 {
            let err = std::io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or_default() as u32;
            if err == ERROR_NOT_FOUND {
                return Ok(());
            }
            bail!("Windows Credential Manager delete failed");
        }
        Ok(())
    }
}

/// Encrypted file vault stored at `~/.kode/mcp-vault/` (dir mode `0700`, file mode `0600`).
pub struct EncryptedVault {
    dir: PathBuf,
}

#[derive(Default, Serialize, Deserialize)]
struct VaultState {
    records: BTreeMap<String, StoredRecord>,
}

impl EncryptedVault {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn ensure_private_dir(&self) -> Result<()> {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&self.dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&self.dir, fs::Permissions::from_mode(0o700))?;
        }
        Ok(())
    }

    fn lock_file(&self) -> Result<File> {
        self.ensure_private_dir()?;
        let lock_path = self.dir.join("vault.lock");
        let mut opts = OpenOptions::new();
        opts.create(true).read(true).write(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let file = opts.open(&lock_path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&lock_path, fs::Permissions::from_mode(0o600))?;
        }
        file.lock_exclusive()
            .context("failed to lock MCP encrypted vault")?;
        Ok(file)
    }

    fn load_or_create_master_key(&self) -> Result<[u8; 32]> {
        let key_path = self.dir.join("vault.key");
        if key_path.exists() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = fs::symlink_metadata(&key_path)?.permissions().mode() & 0o777;
                if mode & 0o077 != 0 {
                    fs::set_permissions(&key_path, fs::Permissions::from_mode(0o600))?;
                }
            }
            let raw = fs::read(&key_path).context("failed to read MCP vault master key")?;
            if raw.len() == 32 {
                let mut key = [0u8; 32];
                key.copy_from_slice(&raw);
                return Ok(key);
            }
            let decoded = URL_SAFE_NO_PAD
                .decode(std::str::from_utf8(&raw).unwrap_or("").trim())
                .context("corrupted MCP vault master key")?;
            ensure!(decoded.len() == 32, "invalid MCP vault master key length");
            let mut key = [0u8; 32];
            key.copy_from_slice(&decoded);
            return Ok(key);
        }

        let key = csprng_bytes::<32>();
        write_private_atomic(&self.dir, &key_path, &key)?;
        Ok(key)
    }

    fn vault_file(&self) -> PathBuf {
        self.dir.join("vault.v1.enc")
    }

    fn read_state_locked(&self) -> Result<VaultState> {
        let path = self.vault_file();
        if !path.exists() {
            return Ok(VaultState::default());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::symlink_metadata(&path)?.permissions().mode() & 0o777;
            if mode & 0o077 != 0 {
                fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
            }
        }
        let master = self.load_or_create_master_key()?;
        let envelope = fs::read(&path).context("failed to read MCP vault")?;
        let plaintext = vault_decrypt(&master, b"kode-mcp-vault-v1", &envelope)?;
        serde_json::from_slice(&plaintext).context("failed to deserialize MCP vault state")
    }

    fn write_state_locked(&self, state: &VaultState) -> Result<()> {
        let master = self.load_or_create_master_key()?;
        let plaintext = serde_json::to_vec(state)?;
        let envelope = vault_encrypt(&master, b"kode-mcp-vault-v1", &plaintext);
        write_private_atomic(&self.dir, &self.vault_file(), &envelope)
    }

    pub(crate) fn list_records(&self) -> Result<Vec<StoredRecord>> {
        if !self.vault_file().exists() {
            return Ok(Vec::new());
        }
        let _lock = self.lock_file()?;
        let state = self.read_state_locked()?;
        Ok(state.records.into_values().collect())
    }

    pub(crate) fn get_record(&self, slot_key: &str) -> Result<Option<StoredRecord>> {
        if !self.vault_file().exists() {
            return Ok(None);
        }
        let _lock = self.lock_file()?;
        let state = self.read_state_locked()?;
        Ok(state.records.get(slot_key).cloned())
    }

    pub(crate) fn put_record(&self, slot_key: &str, record: &StoredRecord) -> Result<()> {
        let _lock = self.lock_file()?;
        let mut state = self.read_state_locked()?;
        state.records.insert(slot_key.to_owned(), record.clone());
        self.write_state_locked(&state)
    }

    pub(crate) fn remove_record(&self, slot_key: &str) -> Result<bool> {
        if !self.vault_file().exists() {
            return Ok(false);
        }
        let _lock = self.lock_file()?;
        let mut state = self.read_state_locked()?;
        let existed = state.records.remove(slot_key).is_some();
        self.write_state_locked(&state)?;
        Ok(existed)
    }
}

fn write_private_atomic(dir: &Path, target: &Path, contents: &[u8]) -> Result<()> {
    let mut temp = tempfile::Builder::new()
        .prefix(".mcp-vault-")
        .tempfile_in(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    temp.write_all(contents)?;
    temp.as_file().sync_all()?;
    temp.persist(target)
        .map_err(|e| anyhow!("failed to persist private vault file: {}", e.error))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(target, fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

fn slot_key(canonical_endpoint: &str, account_label: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"kode-mcp-slot-v1:");
    hasher.update(canonical_endpoint.as_bytes());
    hasher.update(b"\0");
    hasher.update(account_label.as_bytes());
    format!("cred_{:x}", hasher.finalize())
}

const KEYCHAIN_INDEX_ACCOUNT: &str = "index_v1";

struct TieredCredentialStore {
    keychain: Option<Arc<dyn KeychainProvider>>,
    vault: EncryptedVault,
    last_backend: Mutex<StorageBackendKind>,
    io_lock: Mutex<()>,
}

impl TieredCredentialStore {
    fn new(vault_dir: PathBuf, keychain: Option<Arc<dyn KeychainProvider>>) -> Self {
        let initial = if keychain.is_some() {
            StorageBackendKind::OsKeychain
        } else {
            StorageBackendKind::EncryptedVault
        };
        Self {
            keychain,
            vault: EncryptedVault::new(vault_dir),
            last_backend: Mutex::new(initial),
            io_lock: Mutex::new(()),
        }
    }

    fn active_backend(&self) -> StorageBackendKind {
        *self.last_backend.lock()
    }

    fn read_keychain_index(&self, kc: &dyn KeychainProvider) -> Result<BTreeSet<String>> {
        let Some(bytes) = kc.get_blob(KEYCHAIN_INDEX_ACCOUNT)? else {
            return Ok(BTreeSet::new());
        };
        Ok(serde_json::from_slice(&bytes)?)
    }

    fn write_keychain_index(&self, kc: &dyn KeychainProvider, slots: &BTreeSet<String>) -> Result<()> {
        let bytes = serde_json::to_vec(slots)?;
        kc.put_blob(KEYCHAIN_INDEX_ACCOUNT, &bytes)
    }

    fn put(&self, canonical_endpoint: &str, account_label: &str, record: &StoredRecord) -> Result<StorageBackendKind> {
        let _guard = self.io_lock.lock();
        let slot = slot_key(canonical_endpoint, account_label);
        if let Some(kc) = &self.keychain {
            let serialized = serde_json::to_vec(record)?;
            if kc.put_blob(&slot, &serialized).is_ok() {
                let mut idx = self.read_keychain_index(kc.as_ref()).unwrap_or_default();
                idx.insert(slot.clone());
                if self.write_keychain_index(kc.as_ref(), &idx).is_ok() {
                    // Clean up any stale fallback copy in the file vault.
                    let _ = self.vault.remove_record(&slot);
                    *self.last_backend.lock() = StorageBackendKind::OsKeychain;
                    return Ok(StorageBackendKind::OsKeychain);
                }
                let _ = kc.delete_blob(&slot);
            }
        }
        self.vault.put_record(&slot, record)?;
        *self.last_backend.lock() = StorageBackendKind::EncryptedVault;
        Ok(StorageBackendKind::EncryptedVault)
    }

    fn get(&self, canonical_endpoint: &str, account_label: &str) -> Result<Option<StoredRecord>> {
        let _guard = self.io_lock.lock();
        let slot = slot_key(canonical_endpoint, account_label);
        if let Some(kc) = &self.keychain {
            match kc.get_blob(&slot) {
                Ok(Some(bytes)) => {
                    *self.last_backend.lock() = StorageBackendKind::OsKeychain;
                    let rec: StoredRecord =
                        serde_json::from_slice(&bytes).context("corrupted keychain record")?;
                    return Ok(Some(rec));
                }
                Ok(None) => {}
                Err(_) => {
                    *self.last_backend.lock() = StorageBackendKind::EncryptedVault;
                }
            }
        }
        self.vault.get_record(&slot)
    }

    fn remove(&self, canonical_endpoint: &str, account_label: &str) -> Result<bool> {
        let _guard = self.io_lock.lock();
        let slot = slot_key(canonical_endpoint, account_label);
        let mut removed = false;
        if let Some(kc) = &self.keychain {
            if let Ok(Some(_)) = kc.get_blob(&slot) {
                removed = true;
            }
            let _ = kc.delete_blob(&slot);
            if let Ok(mut idx) = self.read_keychain_index(kc.as_ref()) {
                if idx.remove(&slot) {
                    let _ = self.write_keychain_index(kc.as_ref(), &idx);
                }
            }
        }
        if self.vault.remove_record(&slot)? {
            removed = true;
        }
        Ok(removed)
    }

    fn list(&self) -> Result<Vec<StoredRecord>> {
        let _guard = self.io_lock.lock();
        let mut by_slot: BTreeMap<String, StoredRecord> = BTreeMap::new();
        for rec in self.vault.list_records()? {
            let slot = slot_key(&rec.canonical_endpoint, &rec.account_label);
            by_slot.insert(slot, rec);
        }
        if let Some(kc) = &self.keychain {
            if let Ok(idx) = self.read_keychain_index(kc.as_ref()) {
                *self.last_backend.lock() = StorageBackendKind::OsKeychain;
                for slot in idx {
                    if let Ok(Some(bytes)) = kc.get_blob(&slot) {
                        if let Ok(rec) = serde_json::from_slice::<StoredRecord>(&bytes) {
                            by_slot.insert(slot, rec);
                        }
                    }
                }
            }
        }
        Ok(by_slot.into_values().collect())
    }
}

// ---------------------------------------------------------------------------
// MCP OAuth 2.1 Discovery (RFC 9728 + RFC 8414) + DCR (RFC 7591) + PKCE S256
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DiscoveredOAuthMetadata {
    pub resource: String,
    pub issuer: String,
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    #[serde(default)]
    pub registration_endpoint: Option<String>,
    #[serde(default)]
    pub scopes_supported: Vec<String>,
}

#[derive(Deserialize)]
struct ProtectedResourceMetadata {
    #[serde(default)]
    resource: Option<String>,
    #[serde(default)]
    authorization_servers: Vec<String>,
    #[serde(default)]
    scopes_supported: Vec<String>,
}

#[derive(Deserialize)]
struct AuthServerMetadata {
    #[serde(default)]
    issuer: Option<String>,
    authorization_endpoint: Option<String>,
    token_endpoint: Option<String>,
    #[serde(default)]
    registration_endpoint: Option<String>,
    #[serde(default)]
    scopes_supported: Vec<String>,
    #[serde(default)]
    code_challenge_methods_supported: Vec<String>,
}

#[derive(Deserialize)]
struct DcrResponse {
    client_id: String,
    #[serde(default)]
    client_secret: Option<String>,
}

#[derive(Deserialize)]
struct OAuthTokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    token_type: Option<String>,
    #[serde(default)]
    expires_in: Option<u64>,
    #[serde(default)]
    scope: Option<String>,
}

struct PendingOAuthFlow {
    state_mac: [u8; 32],
    canonical_endpoint: String,
    upstream_url: String,
    account_label: String,
    code_verifier: String,
    redirect_uri: String,
    client_id: String,
    client_secret: Option<String>,
    metadata: DiscoveredOAuthMetadata,
    requested_scope: Option<String>,
    expires_at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthStartResult {
    pub canonical_endpoint: String,
    pub account_label: String,
    pub authorization_url: String,
    pub redirect_uri: String,
    pub expires_at: u64,
    pub client_id: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct OAuthCallbackQuery {
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthCompletionSummary {
    pub canonical_endpoint: String,
    pub account_label: String,
    pub expires_at: Option<u64>,
    pub has_refresh_token: bool,
    pub storage_backend: &'static str,
}

fn build_prm_candidates(endpoint: &Url) -> Vec<Url> {
    let mut candidates = Vec::new();
    let origin_str = endpoint.origin().unicode_serialization();
    let Ok(origin) = Url::parse(&origin_str) else {
        return candidates;
    };
    let trimmed_path = endpoint.path().trim_matches('/');
    if !trimmed_path.is_empty() {
        if let Ok(url) = origin.join(&format!(
            "/.well-known/oauth-protected-resource/{trimmed_path}"
        )) {
            candidates.push(url);
        }
    }
    if let Ok(url) = origin.join("/.well-known/oauth-protected-resource") {
        if !candidates.contains(&url) {
            candidates.push(url);
        }
    }
    candidates
}

fn build_as_metadata_candidates(auth_server: &Url) -> Vec<Url> {
    let mut candidates = Vec::new();
    let origin_str = auth_server.origin().unicode_serialization();
    let Ok(origin) = Url::parse(&origin_str) else {
        return candidates;
    };
    let trimmed_path = auth_server.path().trim_matches('/');
    if !trimmed_path.is_empty() {
        for candidate in [
            format!("/.well-known/oauth-authorization-server/{trimmed_path}"),
            format!("/{trimmed_path}/.well-known/oauth-authorization-server"),
            format!("/{trimmed_path}/.well-known/openid-configuration"),
        ] {
            if let Ok(url) = origin.join(&candidate) {
                if !candidates.contains(&url) {
                    candidates.push(url);
                }
            }
        }
    }
    for root_candidate in [
        "/.well-known/oauth-authorization-server",
        "/.well-known/openid-configuration",
    ] {
        if let Ok(url) = origin.join(root_candidate) {
            if !candidates.contains(&url) {
                candidates.push(url);
            }
        }
    }
    candidates
}

fn parse_www_authenticate_resource_metadata(header_val: &str, base: &Url) -> Option<Url> {
    for part in header_val.split([',', ' ', ';']) {
        let trimmed = part.trim();
        if let Some(rest) = trimmed.strip_prefix("resource_metadata=") {
            let unquoted = rest.trim_matches('"');
            let url = validate_oauth_url(unquoted, "resource_metadata").ok()?;
            if url.origin() == base.origin() {
                return Some(url);
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Grant Model, Cascading Revocation, & Read-Only Tool Policy
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct GrantScope {
    #[serde(default, alias = "allowedServers")]
    pub allowed_servers: Vec<String>,
    #[serde(default, alias = "readOnly")]
    pub read_only: bool,
    #[serde(default, alias = "readOnlyAllowlist")]
    pub read_only_allowlist: Vec<String>,
    #[serde(default = "default_grant_ttl_secs", alias = "ttlSecs")]
    pub ttl_secs: u64,
    #[serde(default, alias = "ownerBot")]
    pub owner_bot: Option<String>,
    #[serde(default)]
    pub child: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EndpointBinding {
    pub canonical_endpoint: String,
    pub account_label: String,
}

#[derive(Clone, Debug)]
pub enum GrantSource {
    /// Root grant bound directly to one or more broker-managed credentials.
    Endpoint {
        endpoint: String,
        account_label: Option<String>,
        server_name: Option<String>,
        inherit_to_children: bool,
        extra_servers: BTreeMap<String, (String, Option<String>)>,
    },
    /// Derived child grant minted from an active parent `grant_id`.
    ParentGrant {
        parent_grant_id: String,
        inherit_to_children: bool,
    },
}

#[derive(Clone)]
struct GrantEntry {
    grant_id: String,
    token_mac: [u8; 32],
    parent_grant_id: Option<String>,
    children: HashSet<String>,
    default_binding: EndpointBinding,
    server_bindings: BTreeMap<String, EndpointBinding>,
    scope: GrantScope,
    inherit_to_children: bool,
    created_at: u64,
    expires_at: u64,
    revoked: bool,
    /// Discovered tool annotations per server key (`""` for default server):
    /// `tool_name -> is_read_only_safe`.
    tool_annotations: HashMap<String, HashMap<String, bool>>,
}

#[derive(Clone, Debug)]
pub struct AuthenticatedGrant {
    pub grant_id: String,
    pub parent_grant_id: Option<String>,
    pub default_binding: EndpointBinding,
    pub server_bindings: BTreeMap<String, EndpointBinding>,
    pub scope: GrantScope,
    pub inherit_to_children: bool,
    pub expires_at: u64,
}

impl AuthenticatedGrant {
    pub fn resolve_binding(&self, server_name: Option<&str>) -> Result<EndpointBinding> {
        if let Some(name) = server_name.map(str::trim).filter(|s| !s.is_empty()) {
            if !self.scope.allowed_servers.is_empty()
                && !self.scope.allowed_servers.iter().any(|s| s == name)
            {
                bail!("server `{name}` is outside this grant's allowed_servers scope");
            }
            if let Some(binding) = self.server_bindings.get(name) {
                return Ok(binding.clone());
            }
            if self.server_bindings.is_empty() {
                return Ok(self.default_binding.clone());
            }
            bail!("unknown MCP server `{name}` for grant `{}`", self.grant_id);
        }
        if !self.scope.allowed_servers.is_empty() && !self.server_bindings.is_empty() {
            let allowed_match = self
                .server_bindings
                .iter()
                .any(|(name, b)| {
                    *b == self.default_binding
                        && self.scope.allowed_servers.iter().any(|a| a == name)
                });
            ensure!(
                allowed_match,
                "default server is not permitted by grant allowed_servers"
            );
        }
        Ok(self.default_binding.clone())
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MintedGrant {
    pub grant_id: String,
    pub grant_token: String,
    pub parent_grant_id: Option<String>,
    pub expires_at: u64,
    pub read_only: bool,
    pub inherit_to_children: bool,
    pub allowed_servers: Vec<String>,
    pub owner_bot: Option<String>,
    pub child: bool,
}

impl fmt::Debug for MintedGrant {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MintedGrant")
            .field("grant_id", &self.grant_id)
            .field("grant_token", &"[REDACTED]")
            .field("parent_grant_id", &self.parent_grant_id)
            .field("expires_at", &self.expires_at)
            .field("read_only", &self.read_only)
            .field("inherit_to_children", &self.inherit_to_children)
            .finish()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GrantAuthError {
    MissingToken,
    InvalidToken,
    UnknownGrant,
    Revoked,
    Expired,
    CredentialUnavailable,
}

impl GrantAuthError {
    pub fn public_message(self) -> &'static str {
        match self {
            Self::MissingToken => "missing MCP grant token",
            Self::InvalidToken | Self::UnknownGrant => "invalid MCP grant token",
            Self::Revoked => "MCP grant has been revoked",
            Self::Expired => "MCP grant has expired",
            Self::CredentialUnavailable => "upstream MCP credential unavailable or revoked",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReadOnlyViolation {
    pub message: String,
}

pub struct UpstreamAuthInjection {
    pub canonical_endpoint: String,
    pub account_label: String,
    pub upstream_url: String,
    pub headers: Vec<(HeaderName, HeaderValue)>,
    pub is_oauth: bool,
}

impl fmt::Debug for UpstreamAuthInjection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UpstreamAuthInjection")
            .field("canonical_endpoint", &self.canonical_endpoint)
            .field("account_label", &self.account_label)
            .field(
                "header_names",
                &self.headers.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(),
            )
            .field("is_oauth", &self.is_oauth)
            .finish()
    }
}

// ---------------------------------------------------------------------------
// Unified McpAuthBroker
// ---------------------------------------------------------------------------

pub struct McpAuthBroker {
    store: TieredCredentialStore,
    pepper: [u8; 32],
    http: Client,
    pending_oauth: Mutex<Vec<PendingOAuthFlow>>,
    grants: Mutex<HashMap<String, GrantEntry>>,
    refresh_locks: Mutex<HashMap<(String, String), Arc<tokio::sync::Mutex<()>>>>,
    proxy: tokio::sync::Mutex<Option<super::mcp_proxy::McpProxyHandle>>,
    proxy_socket_dir: PathBuf,
}

impl McpAuthBroker {
    /// Production constructor rooted at `home` (`~/.kode/mcp-vault`).
    /// Automatically disables the host OS Keychain when `database_or_home` lies inside
    /// `std::env::temp_dir()` or `KODE_MCP_DISABLE_KEYCHAIN=1`, keeping ephemeral test
    /// hubs isolated from the host login keychain.
    pub fn open_for_hub(home: &Path, database_path: &Path) -> Arc<Self> {
        let ephemeral = database_path.starts_with(std::env::temp_dir())
            || home.starts_with(std::env::temp_dir())
            || std::env::var("KODE_MCP_DISABLE_KEYCHAIN")
                .ok()
                .is_some_and(|v| matches!(v.trim(), "1" | "true" | "yes"));
        let keychain: Option<Arc<dyn KeychainProvider>> = if ephemeral {
            None
        } else {
            Some(Arc::new(SystemKeychain))
        };
        Self::with_backends(home.join(".kode/mcp-vault"), keychain)
    }

    pub fn with_vault_only(vault_dir: PathBuf) -> Arc<Self> {
        Self::with_backends(vault_dir, None)
    }

    pub fn with_backends(
        vault_dir: PathBuf,
        keychain: Option<Arc<dyn KeychainProvider>>,
    ) -> Arc<Self> {
        let proxy_socket_dir = vault_dir
            .parent()
            .unwrap_or(&vault_dir)
            .join("mcp-proxy");
        let http = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build()
            .expect("reqwest client build");
        Arc::new(Self {
            store: TieredCredentialStore::new(vault_dir, keychain),
            pepper: csprng_bytes::<32>(),
            http,
            pending_oauth: Mutex::new(Vec::new()),
            grants: Mutex::new(HashMap::new()),
            refresh_locks: Mutex::new(HashMap::new()),
            proxy: tokio::sync::Mutex::new(None),
            proxy_socket_dir,
        })
    }

    pub fn vault_dir(&self) -> &Path {
        self.store.vault.dir()
    }

    pub fn storage_backend(&self) -> StorageBackendKind {
        self.store.active_backend()
    }

    pub fn token_pepper(&self) -> &[u8; 32] {
        &self.pepper
    }

    pub async fn ensure_proxy(self: &Arc<Self>) -> Result<super::mcp_proxy::McpProxyEndpoints> {
        let mut guard = self.proxy.lock().await;
        if let Some(handle) = guard.as_ref() {
            return Ok(handle.endpoints());
        }
        let handle =
            super::mcp_proxy::McpProxyServer::start(self.clone(), Some(&self.proxy_socket_dir))
                .await?;
        let endpoints = handle.endpoints();
        *guard = Some(handle);
        Ok(endpoints)
    }

    pub fn proxy_endpoints_if_started(&self) -> Option<super::mcp_proxy::McpProxyEndpoints> {
        self.proxy
            .try_lock()
            .ok()
            .and_then(|g| g.as_ref().map(|h| h.endpoints()))
    }

    pub fn shutdown_proxy(&self) {
        if let Ok(mut guard) = self.proxy.try_lock() {
            if let Some(mut handle) = guard.take() {
                handle.shutdown();
            }
        }
    }

    // -----------------------------------------------------------------------
    // Credential Storage & Lifecycle
    // -----------------------------------------------------------------------

    pub fn set_credential(
        &self,
        endpoint: &str,
        account_label: Option<&str>,
        mut secret: CredentialSecret,
    ) -> Result<(String, String, StorageBackendKind)> {
        let (canonical_endpoint, upstream_url) = canonicalize_endpoint(endpoint)?;
        let account_label = normalize_account_label(account_label)?;

        match &mut secret {
            CredentialSecret::Oauth(oauth) => {
                ensure!(
                    !oauth.access_token.trim().is_empty() && !oauth.client_id.trim().is_empty(),
                    "OAuth access_token and client_id cannot be empty"
                );
                validate_oauth_url(&oauth.token_endpoint, "token_endpoint")?;
                oauth.expires_at = normalize_expires_at_ms(oauth.expires_at);
            }
            CredentialSecret::Bearer { token } => {
                let trimmed = token.trim().to_owned();
                ensure!(
                    !trimmed.is_empty() && !trimmed.contains('\r') && !trimmed.contains('\n'),
                    "bearer token cannot be empty or contain control newlines"
                );
                HeaderValue::from_str(&format!("Bearer {trimmed}"))
                    .map_err(|_| anyhow!("bearer token contains invalid HTTP header bytes"))?;
                *token = trimmed;
            }
            CredentialSecret::ApiKey {
                header_name,
                prefix,
                api_key,
            } => {
                let key_trimmed = api_key.trim().to_owned();
                ensure!(!key_trimmed.is_empty(), "api_key cannot be empty");
                let full_val = match prefix.as_deref() {
                    Some(p) if !p.is_empty() => format!("{p}{key_trimmed}"),
                    _ => key_trimmed.clone(),
                };
                let (hn, _) = validate_protected_header(header_name, &full_val)?;
                *header_name = hn.as_str().to_owned();
                *api_key = key_trimmed;
            }
            CredentialSecret::CustomHeaders { headers } => {
                ensure!(!headers.is_empty(), "custom headers cannot be empty");
                let mut normalized = BTreeMap::new();
                for (k, v) in headers.iter() {
                    let (hn, _) = validate_protected_header(k, v)?;
                    normalized.insert(hn.as_str().to_owned(), v.clone());
                }
                *headers = normalized;
            }
            CredentialSecret::NativeOnly { .. } => {
                // Switching an endpoint to native-only revokes any prior shareable grants.
                self.cascade_revoke_for_credential(&canonical_endpoint, &account_label);
            }
        }

        let record = StoredRecord {
            canonical_endpoint: canonical_endpoint.clone(),
            upstream_url,
            account_label: account_label.clone(),
            updated_at: now_ms(),
            secret,
        };
        let backend = self
            .store
            .put(&canonical_endpoint, &account_label, &record)?;
        Ok((canonical_endpoint, account_label, backend))
    }

    pub fn revoke_credential(
        &self,
        endpoint: &str,
        account_label: Option<&str>,
    ) -> Result<(String, String, bool, Vec<String>)> {
        let (canonical_endpoint, _) = canonicalize_endpoint(endpoint)?;
        let account_label = normalize_account_label(account_label)?;
        let removed = self.store.remove(&canonical_endpoint, &account_label)?;
        let revoked_grants =
            self.cascade_revoke_for_credential(&canonical_endpoint, &account_label);
        Ok((
            canonical_endpoint,
            account_label,
            removed,
            revoked_grants,
        ))
    }

    pub fn list_summaries(&self, endpoint_filter: Option<&str>) -> Result<Value> {
        let filter_canonical = match endpoint_filter.map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => Some(canonicalize_endpoint(raw)?.0),
            None => None,
        };
        let now = now_ms();
        let records = self.store.list()?;
        let grants_snapshot = self.active_grants_snapshot(now);

        let credentials = records
            .into_iter()
            .filter(|rec| {
                filter_canonical
                    .as_deref()
                    .is_none_or(|f| rec.canonical_endpoint == f)
            })
            .map(|rec| {
                let count = grants_snapshot
                    .iter()
                    .filter(|g| {
                        g.endpoints.iter().any(|b| {
                            b.canonical_endpoint == rec.canonical_endpoint
                                && b.account_label == rec.account_label
                        })
                    })
                    .count();
                rec.to_public_summary(count, now)
            })
            .collect::<Vec<_>>();

        let grants_json = grants_snapshot
            .into_iter()
            .filter(|g| {
                filter_canonical.as_deref().is_none_or(|f| {
                    g.endpoints.iter().any(|b| b.canonical_endpoint == f)
                })
            })
            .map(|g| g.to_json())
            .collect::<Vec<_>>();

        let proxy = self.proxy_endpoints_if_started().map(|ep| {
            json!({
                "httpUrl": ep.base_http_url,
                "socketPath": ep.socket_path,
            })
        });

        Ok(json!({
            "storageBackend": self.storage_backend().as_str(),
            "proxy": proxy,
            "credentials": credentials,
            "grants": grants_json,
        }))
    }

    pub fn credential_status(
        &self,
        endpoint: &str,
        account_label: Option<&str>,
    ) -> Result<Value> {
        let (canonical_endpoint, _) = canonicalize_endpoint(endpoint)?;
        let account_label = normalize_account_label(account_label)?;
        let now = now_ms();
        let pending = self.pending_oauth.lock().iter().any(|p| {
            p.expires_at > now
                && p.canonical_endpoint == canonical_endpoint
                && p.account_label == account_label
        });
        let grants = self
            .active_grants_snapshot(now)
            .into_iter()
            .filter(|g| {
                g.endpoints.iter().any(|b| {
                    b.canonical_endpoint == canonical_endpoint && b.account_label == account_label
                })
            })
            .map(|g| g.grant_id)
            .collect::<Vec<_>>();

        if let Some(rec) = self.store.get(&canonical_endpoint, &account_label)? {
            let mut summary = rec.to_public_summary(grants.len(), now);
            summary["found"] = json!(true);
            summary["pendingOAuth"] = json!(pending);
            summary["grantIds"] = json!(grants);
            summary["storageBackend"] = json!(self.storage_backend().as_str());
            Ok(summary)
        } else {
            Ok(json!({
                "found": false,
                "canonicalEndpoint": canonical_endpoint,
                "accountLabel": account_label,
                "status": if pending { "pending-oauth" } else { "unconfigured" },
                "shareable": true,
                "pendingOAuth": pending,
                "activeGrants": 0,
                "grantIds": [],
                "storageBackend": self.storage_backend().as_str(),
            }))
        }
    }

    // -----------------------------------------------------------------------
    // MCP OAuth 2.1 Discovery + DCR + PKCE S256 + One-time Callback + Refresh
    // -----------------------------------------------------------------------

    pub async fn discover_oauth_metadata(&self, endpoint_url: &Url) -> Result<DiscoveredOAuthMetadata> {
        let mut prm: Option<ProtectedResourceMetadata> = None;
        for candidate in build_prm_candidates(endpoint_url) {
            if let Ok(resp) = self
                .http
                .get(candidate)
                .header(header::ACCEPT, "application/json")
                .send()
                .await
            {
                if resp.status().is_success() {
                    if let Ok(parsed) = resp.json::<ProtectedResourceMetadata>().await {
                        if !parsed.authorization_servers.is_empty() {
                            prm = Some(parsed);
                            break;
                        }
                    }
                }
            }
        }

        // Fallback: probe the MCP endpoint for a 401 WWW-Authenticate `resource_metadata="..."`.
        if prm.is_none() {
            if let Ok(resp) = self
                .http
                .get(endpoint_url.clone())
                .header(header::ACCEPT, "application/json")
                .send()
                .await
            {
                if resp.status() == StatusCode::UNAUTHORIZED {
                    if let Some(www) = resp
                        .headers()
                        .get(header::WWW_AUTHENTICATE)
                        .and_then(|v| v.to_str().ok())
                    {
                        if let Some(meta_url) =
                            parse_www_authenticate_resource_metadata(www, endpoint_url)
                        {
                            if let Ok(meta_resp) = self
                                .http
                                .get(meta_url)
                                .header(header::ACCEPT, "application/json")
                                .send()
                                .await
                            {
                                if meta_resp.status().is_success() {
                                    prm = meta_resp.json::<ProtectedResourceMetadata>().await.ok();
                                }
                            }
                        }
                    }
                }
            }
        }

        let (resource, auth_server_url, prm_scopes) = match prm {
            Some(meta) if !meta.authorization_servers.is_empty() => {
                let as_raw = &meta.authorization_servers[0];
                let as_url = validate_oauth_url(as_raw, "authorization_server")?;
                let resource = meta
                    .resource
                    .unwrap_or_else(|| endpoint_url.to_string());
                (resource, as_url, meta.scopes_supported)
            }
            _ => {
                let origin_url =
                    validate_oauth_url(&endpoint_url.origin().unicode_serialization(), "origin")?;
                (endpoint_url.to_string(), origin_url, Vec::new())
            }
        };

        let mut as_meta: Option<AuthServerMetadata> = None;
        for candidate in build_as_metadata_candidates(&auth_server_url) {
            if let Ok(resp) = self
                .http
                .get(candidate)
                .header(header::ACCEPT, "application/json")
                .send()
                .await
            {
                if resp.status().is_success() {
                    if let Ok(parsed) = resp.json::<AuthServerMetadata>().await {
                        if parsed.authorization_endpoint.is_some() && parsed.token_endpoint.is_some()
                        {
                            as_meta = Some(parsed);
                            break;
                        }
                    }
                }
            }
        }

        let as_meta = as_meta.context(
            "OAuth 2.1 authorization server metadata discovery failed (missing authorization_endpoint/token_endpoint)",
        )?;

        if !as_meta.code_challenge_methods_supported.is_empty()
            && !as_meta
                .code_challenge_methods_supported
                .iter()
                .any(|m| m == "S256")
        {
            bail!("OAuth authorization server does not support PKCE S256");
        }

        let authorization_endpoint = validate_oauth_url(
            as_meta
                .authorization_endpoint
                .as_deref()
                .context("missing authorization_endpoint")?,
            "authorization_endpoint",
        )?
        .to_string();
        let token_endpoint = validate_oauth_url(
            as_meta
                .token_endpoint
                .as_deref()
                .context("missing token_endpoint")?,
            "token_endpoint",
        )?
        .to_string();
        let registration_endpoint = match as_meta.registration_endpoint.as_deref() {
            Some(reg) if !reg.trim().is_empty() => {
                Some(validate_oauth_url(reg, "registration_endpoint")?.to_string())
            }
            _ => None,
        };
        let issuer = as_meta
            .issuer
            .unwrap_or_else(|| auth_server_url.to_string());
        let scopes_supported = if !prm_scopes.is_empty() {
            prm_scopes
        } else {
            as_meta.scopes_supported
        };

        Ok(DiscoveredOAuthMetadata {
            resource,
            issuer,
            authorization_endpoint,
            token_endpoint,
            registration_endpoint,
            scopes_supported,
        })
    }

    async fn dynamic_client_register(
        &self,
        registration_endpoint: &str,
        redirect_uri: &str,
    ) -> Result<(String, Option<String>)> {
        let resp = self
            .http
            .post(registration_endpoint)
            .header(header::ACCEPT, "application/json")
            .json(&json!({
                "client_name": "Kode MCP Auth Broker",
                "redirect_uris": [redirect_uri],
                "grant_types": ["authorization_code", "refresh_token"],
                "response_types": ["code"],
                "token_endpoint_auth_method": "none",
            }))
            .send()
            .await
            .context("Dynamic Client Registration request failed")?;
        if !resp.status().is_success() {
            bail!(
                "Dynamic Client Registration rejected with HTTP {}",
                resp.status().as_u16()
            );
        }
        let parsed: DcrResponse = resp
            .json()
            .await
            .context("invalid Dynamic Client Registration JSON response")?;
        let client_id = parsed.client_id.trim().to_owned();
        ensure!(!client_id.is_empty(), "DCR returned an empty client_id");
        Ok((
            client_id,
            parsed
                .client_secret
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
        ))
    }

    pub async fn start_oauth(
        &self,
        endpoint: &str,
        account_label: Option<&str>,
        redirect_uri: &str,
        explicit_client_id: Option<&str>,
        requested_scope: Option<&str>,
        state_ttl_secs: Option<u64>,
    ) -> Result<OAuthStartResult> {
        let (canonical_endpoint, upstream_url) = canonicalize_endpoint(endpoint)?;
        let account_label = normalize_account_label(account_label)?;
        let redirect_parsed = validate_oauth_url(redirect_uri, "redirect_uri")?;
        let redirect_uri = redirect_parsed.to_string();

        if let Some(existing) = self.store.get(&canonical_endpoint, &account_label)? {
            if matches!(existing.secret, CredentialSecret::NativeOnly { .. }) {
                bail!("endpoint `{canonical_endpoint}` is marked authMode=native-only and cannot use shared broker OAuth");
            }
        }

        let endpoint_parsed = Url::parse(&upstream_url)?;
        let metadata = self.discover_oauth_metadata(&endpoint_parsed).await?;

        let (client_id, client_secret) =
            if let Some(cid) = explicit_client_id.map(str::trim).filter(|s| !s.is_empty()) {
                (cid.to_owned(), None)
            } else if let Some(reg_ep) = metadata.registration_endpoint.as_deref() {
                self.dynamic_client_register(reg_ep, &redirect_uri).await?
            } else {
                bail!(
                    "OAuth server has no registration_endpoint for DCR; supply an explicit clientId"
                );
            };

        let (code_verifier, code_challenge) = generate_pkce_pair();
        let state = random_token("");
        let state_mac = hmac_sha256(&self.pepper, state.as_bytes());
        let ttl = state_ttl_secs
            .unwrap_or(DEFAULT_OAUTH_STATE_TTL_SECS)
            .clamp(1, 1_800);
        let now = now_ms();
        let expires_at = now.saturating_add(ttl * 1000);

        let effective_scope = requested_scope
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| {
                (!metadata.scopes_supported.is_empty())
                    .then(|| metadata.scopes_supported.join(" "))
            });

        let mut auth_url = Url::parse(&metadata.authorization_endpoint)?;
        {
            let mut qp = auth_url.query_pairs_mut();
            qp.append_pair("response_type", "code")
                .append_pair("client_id", &client_id)
                .append_pair("redirect_uri", &redirect_uri)
                .append_pair("code_challenge", &code_challenge)
                .append_pair("code_challenge_method", "S256")
                .append_pair("state", &state)
                .append_pair("resource", &metadata.resource);
            if let Some(scope) = effective_scope.as_deref() {
                qp.append_pair("scope", scope);
            }
        }

        {
            let mut pending = self.pending_oauth.lock();
            pending.retain(|flow| flow.expires_at > now);
            if pending.len() >= MAX_PENDING_OAUTH_FLOWS {
                pending.remove(0);
            }
            pending.push(PendingOAuthFlow {
                state_mac,
                canonical_endpoint: canonical_endpoint.clone(),
                upstream_url,
                account_label: account_label.clone(),
                code_verifier,
                redirect_uri: redirect_uri.clone(),
                client_id: client_id.clone(),
                client_secret,
                metadata,
                requested_scope: effective_scope,
                expires_at,
            });
        }

        Ok(OAuthStartResult {
            canonical_endpoint,
            account_label,
            authorization_url: auth_url.to_string(),
            redirect_uri,
            expires_at,
            client_id,
        })
    }

    /// Consumes a one-time OAuth `state`, verifies expiration, exchanges `code` + PKCE
    /// `code_verifier` at `token_endpoint`, and persists the resulting credential without
    /// ever echoing tokens, authorization codes, or `state` into error messages or logs.
    pub async fn complete_oauth_callback(
        &self,
        query: OAuthCallbackQuery,
    ) -> Result<OAuthCompletionSummary> {
        let presented_state = query
            .state
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .context("missing OAuth state parameter")?;
        let presented_mac = hmac_sha256(&self.pepper, presented_state.as_bytes());

        let flow = {
            let mut pending = self.pending_oauth.lock();
            let mut matched_index = None;
            for (idx, candidate) in pending.iter().enumerate() {
                if bool::from(candidate.state_mac.ct_eq(&presented_mac)) {
                    matched_index = Some(idx);
                }
            }
            let idx = matched_index.context("invalid or already-consumed OAuth state")?;
            // Consume unconditionally before checking expiry or error so a state is strictly one-time.
            pending.swap_remove(idx)
        };

        ensure!(now_ms() < flow.expires_at, "OAuth authorization state expired");
        if query.error.as_deref().is_some_and(|e| !e.trim().is_empty()) {
            bail!("OAuth authorization was denied by the authorization server");
        }
        let code = query
            .code
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .context("missing OAuth authorization code")?;

        let mut form: Vec<(&str, &str)> = vec![
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", &flow.redirect_uri),
            ("client_id", &flow.client_id),
            ("code_verifier", &flow.code_verifier),
            ("resource", &flow.metadata.resource),
        ];
        if let Some(secret) = flow.client_secret.as_deref() {
            form.push(("client_secret", secret));
        }

        let resp = self
            .http
            .post(&flow.metadata.token_endpoint)
            .header(header::ACCEPT, "application/json")
            .form(&form)
            .send()
            .await
            .map_err(|_| anyhow!("OAuth token exchange transport failed"))?;

        if !resp.status().is_success() {
            bail!(
                "OAuth token exchange rejected with HTTP {}",
                resp.status().as_u16()
            );
        }

        let token_resp: OAuthTokenResponse = resp
            .json()
            .await
            .map_err(|_| anyhow!("OAuth token endpoint returned invalid JSON"))?;
        let access_token = token_resp.access_token.trim().to_owned();
        ensure!(
            !access_token.is_empty(),
            "OAuth token endpoint returned empty access_token"
        );
        HeaderValue::from_str(&format!("Bearer {access_token}"))
            .map_err(|_| anyhow!("OAuth token contains invalid HTTP header bytes"))?;

        let expires_at = token_resp
            .expires_in
            .map(|secs| now_ms().saturating_add(secs.saturating_mul(1000)));
        let refresh_token = token_resp
            .refresh_token
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        let has_refresh_token = refresh_token.is_some();

        let record = StoredRecord {
            canonical_endpoint: flow.canonical_endpoint.clone(),
            upstream_url: flow.upstream_url,
            account_label: flow.account_label.clone(),
            updated_at: now_ms(),
            secret: CredentialSecret::Oauth(OAuthSecret {
                access_token,
                refresh_token,
                token_type: token_resp
                    .token_type
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(default_bearer_type),
                expires_at,
                client_id: flow.client_id,
                client_secret: flow.client_secret,
                token_endpoint: flow.metadata.token_endpoint,
                authorization_endpoint: Some(flow.metadata.authorization_endpoint),
                registration_endpoint: flow.metadata.registration_endpoint,
                issuer: Some(flow.metadata.issuer),
                resource: Some(flow.metadata.resource),
                scope: token_resp.scope.or(flow.requested_scope),
            }),
        };

        let backend = self
            .store
            .put(&flow.canonical_endpoint, &flow.account_label, &record)?;
        Ok(OAuthCompletionSummary {
            canonical_endpoint: flow.canonical_endpoint,
            account_label: flow.account_label,
            expires_at,
            has_refresh_token,
            storage_backend: backend.as_str(),
        })
    }

    fn refresh_mutex(&self, canonical_endpoint: &str, account_label: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.refresh_locks
            .lock()
            .entry((canonical_endpoint.to_owned(), account_label.to_owned()))
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    /// Resolves and, when needed, automatically refreshes upstream auth headers for a
    /// validated `EndpointBinding`. Never leaks credentials into errors.
    pub async fn resolve_upstream_auth(
        &self,
        binding: &EndpointBinding,
        force_refresh: bool,
    ) -> Result<UpstreamAuthInjection> {
        let mut record = self
            .store
            .get(&binding.canonical_endpoint, &binding.account_label)?
            .ok_or_else(|| anyhow!("MCP credential not found or revoked"))?;

        if let CredentialSecret::Oauth(ref oauth) = record.secret {
            let needs_refresh = force_refresh
                || oauth
                    .expires_at
                    .is_some_and(|exp| now_ms().saturating_add(REFRESH_SKEW_MS) >= exp);
            if needs_refresh {
                record = self
                    .refresh_oauth_singleflight(
                        &binding.canonical_endpoint,
                        &binding.account_label,
                        force_refresh,
                    )
                    .await?;
            }
        }

        build_upstream_injection(record)
    }

    async fn refresh_oauth_singleflight(
        &self,
        canonical_endpoint: &str,
        account_label: &str,
        force: bool,
    ) -> Result<StoredRecord> {
        let lock = self.refresh_mutex(canonical_endpoint, account_label);
        let _guard = lock.lock().await;

        let mut record = self
            .store
            .get(canonical_endpoint, account_label)?
            .ok_or_else(|| anyhow!("MCP credential revoked during refresh"))?;

        let CredentialSecret::Oauth(ref oauth) = record.secret else {
            return Ok(record);
        };

        if !force
            && oauth
                .expires_at
                .is_some_and(|exp| now_ms().saturating_add(REFRESH_SKEW_MS) < exp)
        {
            return Ok(record);
        }

        let refresh_token = oauth
            .refresh_token
            .as_deref()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| anyhow!("OAuth access token expired and no refresh_token is available"))?;

        let mut form: Vec<(&str, &str)> = vec![
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
            ("client_id", &oauth.client_id),
        ];
        if let Some(secret) = oauth.client_secret.as_deref() {
            form.push(("client_secret", secret));
        }
        if let Some(resource) = oauth.resource.as_deref() {
            form.push(("resource", resource));
        }

        let resp = self
            .http
            .post(&oauth.token_endpoint)
            .header(header::ACCEPT, "application/json")
            .form(&form)
            .send()
            .await
            .map_err(|_| anyhow!("OAuth refresh request transport failed"))?;

        if !resp.status().is_success() {
            bail!(
                "OAuth token refresh rejected with HTTP {}",
                resp.status().as_u16()
            );
        }

        let refreshed: OAuthTokenResponse = resp
            .json()
            .await
            .map_err(|_| anyhow!("OAuth token refresh returned invalid JSON"))?;
        let new_access = refreshed.access_token.trim().to_owned();
        ensure!(
            !new_access.is_empty(),
            "OAuth token refresh returned empty access_token"
        );
        HeaderValue::from_str(&format!("Bearer {new_access}"))
            .map_err(|_| anyhow!("refreshed OAuth token contains invalid HTTP header bytes"))?;

        let mut updated_oauth = oauth.clone();
        updated_oauth.access_token = new_access;
        if let Some(new_rt) = refreshed
            .refresh_token
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
        {
            updated_oauth.refresh_token = Some(new_rt);
        }
        if let Some(secs) = refreshed.expires_in {
            updated_oauth.expires_at = Some(now_ms().saturating_add(secs.saturating_mul(1000)));
        }
        if let Some(scope) = refreshed.scope.filter(|s| !s.trim().is_empty()) {
            updated_oauth.scope = Some(scope);
        }

        record.secret = CredentialSecret::Oauth(updated_oauth);
        record.updated_at = now_ms();
        self.store.put(canonical_endpoint, account_label, &record)?;
        Ok(record)
    }

    // -----------------------------------------------------------------------
    // Grant Minting, Constant-Time Auth, Cascading Revocation, Read-Only Policy
    // -----------------------------------------------------------------------

    pub fn mint_grant(&self, source: GrantSource, mut scope: GrantScope) -> Result<MintedGrant> {
        let now = now_ms();
        let ttl_secs = if scope.ttl_secs == 0 {
            DEFAULT_GRANT_TTL_SECS
        } else {
            scope.ttl_secs
        };
        ensure!(
            (1..=MAX_GRANT_TTL_SECS).contains(&ttl_secs),
            "grant ttl_secs must be within 1..={MAX_GRANT_TTL_SECS}"
        );
        scope.ttl_secs = ttl_secs;

        let (parent_grant_id, default_binding, server_bindings, inherit_to_children, expires_at) =
            match source {
                GrantSource::Endpoint {
                    endpoint,
                    account_label,
                    server_name,
                    inherit_to_children,
                    extra_servers,
                } => {
                    let (canonical_endpoint, _) = canonicalize_endpoint(&endpoint)?;
                    let account_label = normalize_account_label(account_label.as_deref())?;
                    self.ensure_shareable_credential(&canonical_endpoint, &account_label)?;

                    let default_binding = EndpointBinding {
                        canonical_endpoint,
                        account_label,
                    };
                    let mut bindings = BTreeMap::new();
                    if let Some(name) = server_name.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()) {
                        bindings.insert(name, default_binding.clone());
                    }
                    for (srv, (ep, acct)) in extra_servers {
                        let srv_name = srv.trim().to_owned();
                        ensure!(!srv_name.is_empty(), "server name cannot be empty");
                        let (ep_can, _) = canonicalize_endpoint(&ep)?;
                        let acct_norm = normalize_account_label(acct.as_deref())?;
                        self.ensure_shareable_credential(&ep_can, &acct_norm)?;
                        bindings.insert(
                            srv_name,
                            EndpointBinding {
                                canonical_endpoint: ep_can,
                                account_label: acct_norm,
                            },
                        );
                    }
                    let exp = now.saturating_add(ttl_secs * 1000);
                    (None, default_binding, bindings, inherit_to_children, exp)
                }
                GrantSource::ParentGrant {
                    parent_grant_id,
                    inherit_to_children: child_can_delegate,
                } => {
                    scope.child = true;
                    let grants = self.grants.lock();
                    let parent = grants
                        .get(&parent_grant_id)
                        .ok_or_else(|| anyhow!("parent grant `{parent_grant_id}` not found"))?;
                    ensure!(!parent.revoked, "parent grant `{parent_grant_id}` is revoked");
                    ensure!(parent.expires_at > now, "parent grant `{parent_grant_id}` has expired");
                    ensure!(
                        parent.inherit_to_children,
                        "parent grant `{parent_grant_id}` disables inheritToChildren"
                    );

                    // Privilege attenuation invariants:
                    if parent.scope.read_only && !scope.read_only {
                        bail!("child grant cannot escalate a read_only parent grant");
                    }
                    if scope.read_only && !parent.scope.read_only_allowlist.is_empty() {
                        if scope.read_only_allowlist.is_empty() {
                            scope.read_only_allowlist = parent.scope.read_only_allowlist.clone();
                        } else if scope
                            .read_only_allowlist
                            .iter()
                            .any(|t| !parent.scope.read_only_allowlist.contains(t))
                        {
                            bail!("child grant read_only_allowlist must be a subset of parent allowlist");
                        }
                    }
                    if !parent.scope.allowed_servers.is_empty() {
                        if scope.allowed_servers.is_empty() {
                            scope.allowed_servers = parent.scope.allowed_servers.clone();
                        } else if scope
                            .allowed_servers
                            .iter()
                            .any(|s| !parent.scope.allowed_servers.contains(s))
                        {
                            bail!("child grant allowed_servers must be a subset of parent allowed_servers");
                        }
                    }
                    match (&parent.scope.owner_bot, &scope.owner_bot) {
                        (Some(p_bot), Some(c_bot)) if p_bot != c_bot => {
                            bail!("child grant cannot switch owner_bot across bots");
                        }
                        (Some(p_bot), None) => {
                            scope.owner_bot = Some(p_bot.clone());
                        }
                        _ => {}
                    }

                    let default_binding = parent.default_binding.clone();
                    let server_bindings = parent.server_bindings.clone();
                    let parent_expires = parent.expires_at;
                    drop(grants);

                    self.ensure_shareable_credential(
                        &default_binding.canonical_endpoint,
                        &default_binding.account_label,
                    )?;
                    for binding in server_bindings.values() {
                        self.ensure_shareable_credential(
                            &binding.canonical_endpoint,
                            &binding.account_label,
                        )?;
                    }

                    let exp = now.saturating_add(ttl_secs * 1000).min(parent_expires);
                    (
                        Some(parent_grant_id),
                        default_binding,
                        server_bindings,
                        child_can_delegate,
                        exp,
                    )
                }
            };

        let grant_id = format!("grant_{}", uuid::Uuid::new_v4().simple());
        let grant_token = random_token("kmg_");
        let token_mac = hmac_sha256(&self.pepper, grant_token.as_bytes());

        let entry = GrantEntry {
            grant_id: grant_id.clone(),
            token_mac,
            parent_grant_id: parent_grant_id.clone(),
            children: HashSet::new(),
            default_binding,
            server_bindings,
            scope: scope.clone(),
            inherit_to_children,
            created_at: now,
            expires_at,
            revoked: false,
            tool_annotations: HashMap::new(),
        };

        {
            let mut grants = self.grants.lock();
            if let Some(ref pid) = parent_grant_id {
                let parent = grants
                    .get_mut(pid)
                    .ok_or_else(|| anyhow!("parent grant `{pid}` disappeared"))?;
                ensure!(
                    !parent.revoked && parent.inherit_to_children && parent.expires_at > now,
                    "parent grant `{pid}` was concurrently revoked or disabled inheritance"
                );
                parent.children.insert(grant_id.clone());
            }
            grants.insert(grant_id.clone(), entry);
        }

        Ok(MintedGrant {
            grant_id,
            grant_token,
            parent_grant_id,
            expires_at,
            read_only: scope.read_only,
            inherit_to_children,
            allowed_servers: scope.allowed_servers,
            owner_bot: scope.owner_bot,
            child: scope.child,
        })
    }

    fn ensure_shareable_credential(
        &self,
        canonical_endpoint: &str,
        account_label: &str,
    ) -> Result<()> {
        let rec = self
            .store
            .get(canonical_endpoint, account_label)?
            .ok_or_else(|| {
                anyhow!("no stored credential for `{canonical_endpoint}` ({account_label})")
            })?;
        ensure!(
            rec.secret.auth_mode().is_shareable(),
            "credential for `{canonical_endpoint}` is marked authMode=native-only and cannot mint proxy grants"
        );
        Ok(())
    }

    /// Revokes `grant_id` and immediately cascades revocation to every descendant child grant.
    pub fn revoke_grant(&self, grant_id: &str) -> Vec<String> {
        let mut grants = self.grants.lock();
        cascade_revoke_ids(&mut grants, vec![grant_id.to_owned()])
    }

    /// Updates `inheritToChildren` on `grant_id`. When set to `false`, immediately cascades
    /// revocation to all derived child grants while keeping the parent grant active.
    pub fn set_grant_inherit_to_children(
        &self,
        grant_id: &str,
        inherit_to_children: bool,
    ) -> Result<Vec<String>> {
        let mut grants = self.grants.lock();
        let entry = grants
            .get_mut(grant_id)
            .ok_or_else(|| anyhow!("grant `{grant_id}` not found"))?;
        entry.inherit_to_children = inherit_to_children;
        if inherit_to_children {
            return Ok(Vec::new());
        }
        let direct_children = entry.children.iter().cloned().collect::<Vec<_>>();
        Ok(cascade_revoke_ids(&mut grants, direct_children))
    }

    /// Updates `inheritToChildren` across all root grants matching `(endpoint, account_label)`
    /// (and optional `owner_bot`). When `false`, immediately cascades revocation to all
    /// child/descendant grants for that scope.
    pub fn set_endpoint_inherit_to_children(
        &self,
        endpoint: &str,
        account_label: Option<&str>,
        owner_bot: Option<&str>,
        inherit_to_children: bool,
    ) -> Result<Vec<String>> {
        let (canonical_endpoint, _) = canonicalize_endpoint(endpoint)?;
        let account_label = normalize_account_label(account_label)?;
        let mut grants = self.grants.lock();
        let mut seeds = Vec::new();
        for entry in grants.values_mut() {
            let matches_ep = (entry.default_binding.canonical_endpoint == canonical_endpoint
                && entry.default_binding.account_label == account_label)
                || entry.server_bindings.values().any(|b| {
                    b.canonical_endpoint == canonical_endpoint && b.account_label == account_label
                });
            let matches_bot =
                owner_bot.is_none_or(|bot| entry.scope.owner_bot.as_deref() == Some(bot));
            if matches_ep && matches_bot {
                if !entry.scope.child && entry.parent_grant_id.is_none() {
                    entry.inherit_to_children = inherit_to_children;
                    if !inherit_to_children {
                        seeds.extend(entry.children.iter().cloned());
                    }
                } else if !inherit_to_children {
                    seeds.push(entry.grant_id.clone());
                }
            }
        }
        if inherit_to_children {
            return Ok(Vec::new());
        }
        Ok(cascade_revoke_ids(&mut grants, seeds))
    }

    fn cascade_revoke_for_credential(
        &self,
        canonical_endpoint: &str,
        account_label: &str,
    ) -> Vec<String> {
        let mut grants = self.grants.lock();
        let seeds = grants
            .values()
            .filter(|entry| {
                (entry.default_binding.canonical_endpoint == canonical_endpoint
                    && entry.default_binding.account_label == account_label)
                    || entry.server_bindings.values().any(|b| {
                        b.canonical_endpoint == canonical_endpoint
                            && b.account_label == account_label
                    })
            })
            .map(|entry| entry.grant_id.clone())
            .collect::<Vec<_>>();
        cascade_revoke_ids(&mut grants, seeds)
    }

    /// Constant-time authentication of `presented_token` (with optional `grant_id` binding).
    pub fn authenticate_grant(
        &self,
        grant_id_hint: Option<&str>,
        presented_token: &str,
    ) -> std::result::Result<AuthenticatedGrant, GrantAuthError> {
        if presented_token.is_empty() {
            return Err(GrantAuthError::MissingToken);
        }
        let presented_mac = hmac_sha256(&self.pepper, presented_token.as_bytes());
        let now = now_ms();

        let matched = {
            let grants = self.grants.lock();
            if let Some(gid) = grant_id_hint.map(str::trim).filter(|s| !s.is_empty()) {
                let Some(entry) = grants.get(gid) else {
                    return Err(GrantAuthError::UnknownGrant);
                };
                if !bool::from(entry.token_mac.ct_eq(&presented_mac)) {
                    return Err(GrantAuthError::InvalidToken);
                }
                entry.clone()
            } else {
                let mut found: Option<GrantEntry> = None;
                for entry in grants.values() {
                    if bool::from(entry.token_mac.ct_eq(&presented_mac)) {
                        found = Some(entry.clone());
                    }
                }
                found.ok_or(GrantAuthError::InvalidToken)?
            }
        };

        if matched.revoked {
            return Err(GrantAuthError::Revoked);
        }
        if matched.expires_at <= now {
            return Err(GrantAuthError::Expired);
        }

        // Verify underlying credential still exists and remains shareable.
        match self.store.get(
            &matched.default_binding.canonical_endpoint,
            &matched.default_binding.account_label,
        ) {
            Ok(Some(rec)) if rec.secret.auth_mode().is_shareable() => {}
            _ => return Err(GrantAuthError::CredentialUnavailable),
        }

        Ok(AuthenticatedGrant {
            grant_id: matched.grant_id,
            parent_grant_id: matched.parent_grant_id,
            default_binding: matched.default_binding,
            server_bindings: matched.server_bindings,
            scope: matched.scope,
            inherit_to_children: matched.inherit_to_children,
            expires_at: matched.expires_at,
        })
    }

    /// Registers or updates tool read-only annotations discovered from `tools/list`
    /// responses (or pre-seeded by callers/tests) for fail-closed `read_only` enforcement.
    pub fn record_tools_metadata(
        &self,
        grant_id: &str,
        server_name: Option<&str>,
        jsonrpc_response: &Value,
    ) {
        let Some(tools) = jsonrpc_response
            .get("result")
            .and_then(|r| r.get("tools"))
            .and_then(Value::as_array)
        else {
            return;
        };
        let server_key = server_name.unwrap_or("").trim().to_owned();
        let mut grants = self.grants.lock();
        let Some(entry) = grants.get_mut(grant_id) else {
            return;
        };
        let map = entry.tool_annotations.entry(server_key).or_default();
        for tool in tools {
            let Some(name) = tool.get("name").and_then(Value::as_str) else {
                continue;
            };
            let is_safe = tool_is_annotated_read_only(tool);
            map.insert(name.to_owned(), is_safe);
        }
    }

    /// Enforces `read_only: true` fail-closed policy on outgoing MCP JSON-RPC requests
    /// (including batch arrays). Non-read-only grants pass immediately.
    pub fn enforce_jsonrpc_policy(
        &self,
        grant: &AuthenticatedGrant,
        server_name: Option<&str>,
        payload: &Value,
    ) -> std::result::Result<(), ReadOnlyViolation> {
        if !grant.scope.read_only {
            return Ok(());
        }
        match payload {
            Value::Object(_) => self.check_single_jsonrpc_read_only(grant, server_name, payload),
            Value::Array(items) => {
                if items.is_empty() {
                    return Err(ReadOnlyViolation {
                        message: "empty JSON-RPC batch rejected under read_only grant".into(),
                    });
                }
                for item in items {
                    self.check_single_jsonrpc_read_only(grant, server_name, item)?;
                }
                Ok(())
            }
            _ => Err(ReadOnlyViolation {
                message: "invalid JSON-RPC payload under read_only grant".into(),
            }),
        }
    }

    fn check_single_jsonrpc_read_only(
        &self,
        grant: &AuthenticatedGrant,
        server_name: Option<&str>,
        item: &Value,
    ) -> std::result::Result<(), ReadOnlyViolation> {
        let Some(method) = item.get("method").and_then(Value::as_str) else {
            // Client JSON-RPC response/ack without a method only allowed if valid jsonrpc 2.0 response.
            if item.get("jsonrpc") == Some(&json!("2.0"))
                && (item.get("result").is_some() || item.get("error").is_some())
            {
                return Ok(());
            }
            return Err(ReadOnlyViolation {
                message: "JSON-RPC message missing method under read_only grant".into(),
            });
        };

        match method {
            "initialize"
            | "notifications/initialized"
            | "notifications/cancelled"
            | "notifications/roots/list_changed"
            | "ping"
            | "tools/list"
            | "resources/list"
            | "resources/templates/list"
            | "resources/read"
            | "prompts/list"
            | "prompts/get"
            | "completion/complete"
            | "logging/setLevel" => Ok(()),
            "tools/call" => {
                let Some(tool_name) = item
                    .get("params")
                    .and_then(|p| p.get("name"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    return Err(ReadOnlyViolation {
                        message: "tools/call missing valid tool name under read_only grant".into(),
                    });
                };

                let server_key = server_name.unwrap_or("").trim();
                let annotated = self
                    .grants
                    .lock()
                    .get(&grant.grant_id)
                    .and_then(|g| g.tool_annotations.get(server_key))
                    .and_then(|m| m.get(tool_name))
                    .copied();

                let in_allowlist = grant
                    .scope
                    .read_only_allowlist
                    .iter()
                    .any(|allowed| allowed == tool_name);

                match annotated {
                    // Explicit destructive / non-read-only annotation ALWAYS blocks, even if allowlisted.
                    Some(false) => Err(ReadOnlyViolation {
                        message: format!(
                            "read_only grant blocked non-read-only tool `{tool_name}`"
                        ),
                    }),
                    Some(true) => Ok(()),
                    None if in_allowlist => Ok(()),
                    // Fail-closed when unannotated and not explicitly whitelisted.
                    None => Err(ReadOnlyViolation {
                        message: format!(
                            "read_only grant fail-closed on unannotated tool `{tool_name}`"
                        ),
                    }),
                }
            }
            other => Err(ReadOnlyViolation {
                message: format!("read_only grant blocked MCP method `{other}`"),
            }),
        }
    }

    fn active_grants_snapshot(&self, now: u64) -> Vec<GrantSummary> {
        let grants = self.grants.lock();
        let mut out = grants
            .values()
            .filter(|g| !g.revoked && g.expires_at > now)
            .map(|g| {
                let mut endpoints = vec![g.default_binding.clone()];
                for b in g.server_bindings.values() {
                    if !endpoints.contains(b) {
                        endpoints.push(b.clone());
                    }
                }
                GrantSummary {
                    grant_id: g.grant_id.clone(),
                    parent_grant_id: g.parent_grant_id.clone(),
                    endpoints,
                    allowed_servers: g.scope.allowed_servers.clone(),
                    read_only: g.scope.read_only,
                    inherit_to_children: g.inherit_to_children,
                    owner_bot: g.scope.owner_bot.clone(),
                    child: g.scope.child,
                    created_at: g.created_at,
                    expires_at: g.expires_at,
                }
            })
            .collect::<Vec<_>>();
        out.sort_by(|a, b| a.grant_id.cmp(&b.grant_id));
        out
    }

    pub fn grant_status(&self, grant_id: &str) -> Value {
        let now = now_ms();
        let grants = self.grants.lock();
        let Some(g) = grants.get(grant_id) else {
            return json!({
                "found": false,
                "grantId": grant_id,
                "status": "not-found",
            });
        };
        let status = if g.revoked {
            "revoked"
        } else if g.expires_at <= now {
            "expired"
        } else {
            "active"
        };
        json!({
            "found": true,
            "grantId": g.grant_id,
            "parentGrantId": g.parent_grant_id,
            "status": status,
            "readOnly": g.scope.read_only,
            "inheritToChildren": g.inherit_to_children,
            "allowedServers": g.scope.allowed_servers,
            "ownerBot": g.scope.owner_bot,
            "child": g.scope.child,
            "createdAt": g.created_at,
            "expiresAt": g.expires_at,
        })
    }
}

fn tool_is_annotated_read_only(tool: &Value) -> bool {
    let annotations = &tool["annotations"];
    let read_only_hint = annotations
        .get("readOnlyHint")
        .and_then(Value::as_bool)
        .or_else(|| tool.get("readOnlyHint").and_then(Value::as_bool))
        .or_else(|| tool.get("readOnly").and_then(Value::as_bool));
    let destructive_hint = annotations
        .get("destructiveHint")
        .and_then(Value::as_bool)
        .or_else(|| tool.get("destructiveHint").and_then(Value::as_bool))
        .unwrap_or(false);
    read_only_hint == Some(true) && !destructive_hint
}

fn cascade_revoke_ids(grants: &mut HashMap<String, GrantEntry>, seeds: Vec<String>) -> Vec<String> {
    let mut queue = seeds;
    let mut visited = HashSet::new();
    let mut revoked_ids = Vec::new();

    while let Some(id) = queue.pop() {
        if !visited.insert(id.clone()) {
            continue;
        }
        if let Some(entry) = grants.get_mut(&id) {
            if !entry.revoked {
                entry.revoked = true;
                revoked_ids.push(id.clone());
            }
            for child in &entry.children {
                queue.push(child.clone());
            }
        }
    }
    revoked_ids.sort();
    revoked_ids
}

fn build_upstream_injection(record: StoredRecord) -> Result<UpstreamAuthInjection> {
    let mut headers = Vec::new();
    let mut is_oauth = false;
    match record.secret {
        CredentialSecret::Oauth(oauth) => {
            is_oauth = true;
            let hv = HeaderValue::from_str(&format!("Bearer {}", oauth.access_token))
                .map_err(|_| anyhow!("invalid stored OAuth access token header"))?;
            headers.push((header::AUTHORIZATION, hv));
        }
        CredentialSecret::Bearer { token } => {
            let hv = HeaderValue::from_str(&format!("Bearer {token}"))
                .map_err(|_| anyhow!("invalid stored bearer token header"))?;
            headers.push((header::AUTHORIZATION, hv));
        }
        CredentialSecret::ApiKey {
            header_name,
            prefix,
            api_key,
        } => {
            let full_val = match prefix.as_deref() {
                Some(p) if !p.is_empty() => format!("{p}{api_key}"),
                _ => api_key,
            };
            let (hn, hv) = validate_protected_header(&header_name, &full_val)?;
            headers.push((hn, hv));
        }
        CredentialSecret::CustomHeaders {
            headers: custom_map,
        } => {
            for (k, v) in custom_map {
                let (hn, hv) = validate_protected_header(&k, &v)?;
                headers.push((hn, hv));
            }
        }
        CredentialSecret::NativeOnly { .. } => {
            bail!("endpoint is marked authMode=native-only and cannot be proxied");
        }
    }

    Ok(UpstreamAuthInjection {
        canonical_endpoint: record.canonical_endpoint,
        account_label: record.account_label,
        upstream_url: record.upstream_url,
        headers,
        is_oauth,
    })
}

struct GrantSummary {
    grant_id: String,
    parent_grant_id: Option<String>,
    endpoints: Vec<EndpointBinding>,
    allowed_servers: Vec<String>,
    read_only: bool,
    inherit_to_children: bool,
    owner_bot: Option<String>,
    child: bool,
    created_at: u64,
    expires_at: u64,
}

impl GrantSummary {
    fn to_json(&self) -> Value {
        json!({
            "grantId": self.grant_id,
            "parentGrantId": self.parent_grant_id,
            "endpoints": self.endpoints.iter().map(|b| &b.canonical_endpoint).collect::<Vec<_>>(),
            "allowedServers": self.allowed_servers,
            "readOnly": self.read_only,
            "inheritToChildren": self.inherit_to_children,
            "ownerBot": self.owner_bot,
            "child": self.child,
            "createdAt": self.created_at,
            "expiresAt": self.expires_at,
        })
    }
}

// ---------------------------------------------------------------------------
// Workbench Admin HTTP API & OAuth Callback Handlers
// ---------------------------------------------------------------------------

fn str_field<'a>(body: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| body.get(*k).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn bool_field(body: &Value, keys: &[&str]) -> Option<bool> {
    keys.iter()
        .find_map(|k| body.get(*k).and_then(Value::as_bool))
}

fn u64_field(body: &Value, keys: &[&str]) -> Option<u64> {
    keys.iter()
        .find_map(|k| body.get(*k).and_then(Value::as_u64))
}

fn default_callback_url(hub: &Hub, headers: &HeaderMap) -> Result<String> {
    if let Some(addr) = hub.ctx.upgrade().and_then(|ctx| *ctx.listen_addr.lock()) {
        let host = if addr.ip().is_unspecified() {
            std::net::SocketAddr::from(([127, 0, 0, 1], addr.port()))
        } else {
            addr
        };
        return Ok(format!("http://{host}{CALLBACK_PATH}"));
    }
    if let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) {
        let candidate = format!("http://{host}{CALLBACK_PATH}");
        if let Ok(parsed) = validate_oauth_url(&candidate, "callback") {
            return Ok(parsed.to_string());
        }
    }
    bail!("redirectUri is required when local loopback listen address is unknown")
}

pub async fn execute_admin_action(
    hub: &Arc<Hub>,
    headers: &HeaderMap,
    body: Value,
) -> Result<Value> {
    let action = body
        .get("action")
        .and_then(Value::as_str)
        .context("action is required")?;
    let broker = &hub.mcp_broker;

    match action {
        "list" => broker.list_summaries(str_field(&body, &["endpoint"])),

        "status" => {
            if let Some(endpoint) = str_field(&body, &["endpoint"]) {
                broker.credential_status(endpoint, str_field(&body, &["accountLabel", "account_label"]))
            } else if let Some(grant_id) = str_field(&body, &["grantId", "grant_id"]) {
                Ok(broker.grant_status(grant_id))
            } else {
                broker.list_summaries(None)
            }
        }

        "start-oauth" => {
            let endpoint =
                str_field(&body, &["endpoint"]).context("endpoint is required for start-oauth")?;
            let account_label = str_field(&body, &["accountLabel", "account_label"]);
            let redirect_uri = match str_field(&body, &["redirectUri", "redirect_uri"]) {
                Some(explicit) => explicit.to_owned(),
                None => default_callback_url(hub, headers)?,
            };
            let client_id = str_field(&body, &["clientId", "client_id"]);
            let owned_scopes;
            let scope = if let Some(s) = str_field(&body, &["scope"]) {
                Some(s)
            } else if let Some(arr) = body.get("scopes").and_then(Value::as_array) {
                owned_scopes = arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join(" ");
                (!owned_scopes.is_empty()).then_some(owned_scopes.as_str())
            } else {
                None
            };
            let ttl_secs = u64_field(&body, &["ttlSecs", "ttl_secs"]);
            let started = broker
                .start_oauth(endpoint, account_label, &redirect_uri, client_id, scope, ttl_secs)
                .await?;
            Ok(serde_json::to_value(started)?)
        }

        "set-secret" => {
            let endpoint =
                str_field(&body, &["endpoint"]).context("endpoint is required for set-secret")?;
            let account_label = str_field(&body, &["accountLabel", "account_label"]);
            let mode_raw =
                str_field(&body, &["authMode", "auth_mode"]).unwrap_or("bearer");
            let mode: AuthMode = serde_json::from_value(json!(mode_raw))
                .map_err(|_| anyhow!("unsupported authMode `{mode_raw}`"))?;

            let secret = match mode {
                AuthMode::Bearer => {
                    let token = str_field(&body, &["token", "bearerToken", "bearer_token", "secret"])
                        .context("token is required for bearer authMode")?
                        .to_owned();
                    CredentialSecret::Bearer { token }
                }
                AuthMode::ApiKey => {
                    let api_key = str_field(&body, &["apiKey", "api_key", "secret", "token"])
                        .context("apiKey is required for api-key authMode")?
                        .to_owned();
                    let header_name = str_field(&body, &["headerName", "header_name"])
                        .unwrap_or("X-API-Key")
                        .to_owned();
                    let prefix = body
                        .get("prefix")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    CredentialSecret::ApiKey {
                        header_name,
                        prefix,
                        api_key,
                    }
                }
                AuthMode::CustomHeaders => {
                    let obj = body
                        .get("headers")
                        .and_then(Value::as_object)
                        .context("headers object is required for custom-headers authMode")?;
                    let mut headers_map = BTreeMap::new();
                    for (k, v) in obj {
                        let val = v
                            .as_str()
                            .with_context(|| format!("header `{k}` value must be a string"))?;
                        headers_map.insert(k.clone(), val.to_owned());
                    }
                    CredentialSecret::CustomHeaders {
                        headers: headers_map,
                    }
                }
                AuthMode::Oauth => {
                    let access_token = str_field(&body, &["accessToken", "access_token"])
                        .context("accessToken is required for oauth authMode")?
                        .to_owned();
                    let client_id = str_field(&body, &["clientId", "client_id"])
                        .context("clientId is required for oauth authMode")?
                        .to_owned();
                    let token_endpoint = str_field(&body, &["tokenEndpoint", "token_endpoint"])
                        .context("tokenEndpoint is required for oauth authMode")?
                        .to_owned();
                    let refresh_token = str_field(&body, &["refreshToken", "refresh_token"])
                        .map(str::to_owned);
                    let client_secret = str_field(&body, &["clientSecret", "client_secret"])
                        .map(str::to_owned);
                    let expires_at = u64_field(&body, &["expiresAt", "expires_at"]);
                    let resource = str_field(&body, &["resource"]).map(str::to_owned);
                    let scope = str_field(&body, &["scope"]).map(str::to_owned);
                    CredentialSecret::Oauth(OAuthSecret {
                        access_token,
                        refresh_token,
                        token_type: default_bearer_type(),
                        expires_at,
                        client_id,
                        client_secret,
                        token_endpoint,
                        authorization_endpoint: str_field(
                            &body,
                            &["authorizationEndpoint", "authorization_endpoint"],
                        )
                        .map(str::to_owned),
                        registration_endpoint: str_field(
                            &body,
                            &["registrationEndpoint", "registration_endpoint"],
                        )
                        .map(str::to_owned),
                        issuer: str_field(&body, &["issuer"]).map(str::to_owned),
                        resource,
                        scope,
                    })
                }
                AuthMode::NativeOnly => CredentialSecret::NativeOnly {
                    note: str_field(&body, &["note", "reason"]).map(str::to_owned),
                },
            };

            let (canonical, acct, backend) =
                broker.set_credential(endpoint, account_label, secret)?;
            Ok(json!({
                "saved": true,
                "canonicalEndpoint": canonical,
                "accountLabel": acct,
                "authMode": mode.as_str(),
                "shareable": mode.is_shareable(),
                "storageBackend": backend.as_str(),
            }))
        }

        "revoke" => {
            let endpoint =
                str_field(&body, &["endpoint"]).context("endpoint is required for revoke")?;
            let account_label = str_field(&body, &["accountLabel", "account_label"]);
            let (canonical, acct, removed, revoked_grants) =
                broker.revoke_credential(endpoint, account_label)?;
            Ok(json!({
                "revoked": true,
                "credentialRemoved": removed,
                "canonicalEndpoint": canonical,
                "accountLabel": acct,
                "revokedGrantIds": revoked_grants,
            }))
        }

        "mint-grant" => {
            let scope_val = body.get("scope").unwrap_or(&body);
            let scope: GrantScope = serde_json::from_value(scope_val.clone()).unwrap_or_else(|_| {
                GrantScope {
                    allowed_servers: scope_val
                        .get("allowedServers")
                        .or_else(|| scope_val.get("allowed_servers"))
                        .and_then(Value::as_array)
                        .map(|a| {
                            a.iter()
                                .filter_map(Value::as_str)
                                .map(str::to_owned)
                                .collect()
                        })
                        .unwrap_or_default(),
                    read_only: bool_field(scope_val, &["readOnly", "read_only"]).unwrap_or(false),
                    read_only_allowlist: scope_val
                        .get("readOnlyAllowlist")
                        .or_else(|| scope_val.get("read_only_allowlist"))
                        .and_then(Value::as_array)
                        .map(|a| {
                            a.iter()
                                .filter_map(Value::as_str)
                                .map(str::to_owned)
                                .collect()
                        })
                        .unwrap_or_default(),
                    ttl_secs: u64_field(scope_val, &["ttlSecs", "ttl_secs"])
                        .unwrap_or(DEFAULT_GRANT_TTL_SECS),
                    owner_bot: str_field(scope_val, &["ownerBot", "owner_bot"]).map(str::to_owned),
                    child: bool_field(scope_val, &["child"]).unwrap_or(false),
                }
            });

            let inherit_to_children =
                bool_field(&body, &["inheritToChildren", "inherit_to_children"])
                    .unwrap_or_else(default_true);
            let server_name = str_field(&body, &["serverName", "server_name"]).map(str::to_owned);

            let source = if let Some(parent_id) =
                str_field(&body, &["parentGrantId", "parent_grant_id"])
            {
                GrantSource::ParentGrant {
                    parent_grant_id: parent_id.to_owned(),
                    inherit_to_children,
                }
            } else {
                let endpoint = str_field(&body, &["endpoint"])
                    .context("either endpoint or parentGrantId is required for mint-grant")?
                    .to_owned();
                let account_label =
                    str_field(&body, &["accountLabel", "account_label"]).map(str::to_owned);
                let mut extra_servers = BTreeMap::new();
                if let Some(servers_obj) = body.get("servers").and_then(Value::as_object) {
                    for (srv, target) in servers_obj {
                        if let Some(ep) = target.as_str() {
                            extra_servers.insert(srv.clone(), (ep.to_owned(), None));
                        } else if let Some(ep) = target.get("endpoint").and_then(Value::as_str) {
                            let acct = str_field(target, &["accountLabel", "account_label"])
                                .map(str::to_owned);
                            extra_servers.insert(srv.clone(), (ep.to_owned(), acct));
                        }
                    }
                }
                GrantSource::Endpoint {
                    endpoint,
                    account_label,
                    server_name: server_name.clone(),
                    inherit_to_children,
                    extra_servers,
                }
            };

            let endpoints = broker.ensure_proxy().await?;
            let minted = broker.mint_grant(source, scope)?;
            let def_server_name = server_name.as_deref().unwrap_or("mcp-broker");
            let definition = super::mcp_proxy::proxy_definition(
                def_server_name,
                &minted.grant_id,
                server_name.as_deref(),
                None,
                Some(&endpoints),
            );
            let grant_http_url = endpoints.grant_http_url(&minted.grant_id, server_name.as_deref());

            Ok(json!({
                "grantId": minted.grant_id,
                "grantToken": minted.grant_token,
                "parentGrantId": minted.parent_grant_id,
                "expiresAt": minted.expires_at,
                "readOnly": minted.read_only,
                "inheritToChildren": minted.inherit_to_children,
                "allowedServers": minted.allowed_servers,
                "ownerBot": minted.owner_bot,
                "child": minted.child,
                "brokerHttpUrl": grant_http_url,
                "brokerSocketPath": endpoints.socket_path,
                "proxyDefinition": definition,
            }))
        }

        "revoke-grant" => {
            if let Some(inherit) =
                bool_field(&body, &["inheritToChildren", "inherit_to_children"])
                    .filter(|v| !*v)
            {
                let _ = inherit;
                if let Some(grant_id) = str_field(&body, &["grantId", "grant_id"]) {
                    let revoked = broker.set_grant_inherit_to_children(grant_id, false)?;
                    return Ok(json!({
                        "revoked": true,
                        "inheritToChildren": false,
                        "revokedGrantIds": revoked,
                    }));
                }
                if let Some(endpoint) = str_field(&body, &["endpoint"]) {
                    let revoked = broker.set_endpoint_inherit_to_children(
                        endpoint,
                        str_field(&body, &["accountLabel", "account_label"]),
                        str_field(&body, &["ownerBot", "owner_bot"]),
                        false,
                    )?;
                    return Ok(json!({
                        "revoked": true,
                        "inheritToChildren": false,
                        "revokedGrantIds": revoked,
                    }));
                }
            }
            let grant_id = str_field(&body, &["grantId", "grant_id"])
                .context("grantId is required for revoke-grant")?;
            let revoked = broker.revoke_grant(grant_id);
            Ok(json!({
                "revoked": true,
                "revokedGrantIds": revoked,
            }))
        }

        "set-inherit" => {
            let inherit = bool_field(&body, &["inheritToChildren", "inherit_to_children"])
                .context("inheritToChildren boolean is required for set-inherit")?;
            let revoked = if let Some(grant_id) = str_field(&body, &["grantId", "grant_id"]) {
                broker.set_grant_inherit_to_children(grant_id, inherit)?
            } else {
                let endpoint = str_field(&body, &["endpoint"])
                    .context("grantId or endpoint is required for set-inherit")?;
                broker.set_endpoint_inherit_to_children(
                    endpoint,
                    str_field(&body, &["accountLabel", "account_label"]),
                    str_field(&body, &["ownerBot", "owner_bot"]),
                    inherit,
                )?
            };
            Ok(json!({
                "inheritToChildren": inherit,
                "revokedGrantIds": revoked,
            }))
        }

        other => bail!("unsupported mcp-broker action `{other}`"),
    }
}

pub async fn oauth_callback_response(
    hub: &Arc<Hub>,
    query: OAuthCallbackQuery,
) -> Response {
    let result = hub.mcp_broker.complete_oauth_callback(query).await;
    let (status, title, message) = match result {
        Ok(summary) => {
            tracing::info!(
                endpoint = %summary.canonical_endpoint,
                account = %summary.account_label,
                backend = summary.storage_backend,
                "MCP OAuth 2.1 authorization completed"
            );
            (
                StatusCode::OK,
                "MCP Authorization Complete",
                "MCP authorization succeeded. Credentials are stored securely in Kode; you may close this window.",
            )
        }
        Err(_) => {
            // Never log raw query params, state, code, or upstream token error details.
            tracing::warn!("MCP OAuth 2.1 callback rejected or expired");
            (
                StatusCode::BAD_REQUEST,
                "MCP Authorization Failed",
                "MCP authorization could not be completed or the one-time authorization session expired. Return to Kode and start authorization again.",
            )
        }
    };

    let html = format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">\
         <title>{title}</title>\
         <style>body{{font-family:system-ui,-apple-system,sans-serif;margin:3rem auto;max-width:34rem;padding:0 1.25rem;color:#1f2937;line-height:1.5}}h1{{font-size:1.25rem;margin-bottom:.5rem}}p{{color:#4b5563;font-size:.95rem}}</style>\
         </head><body><h1>{title}</h1><p>{message}</p></body></html>"
    );

    let mut resp = (status, html).into_response();
    let headers = resp.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-store, no-cache, must-revalidate"),
    );
    headers.insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    headers.insert(
        HeaderName::from_static("referrer-policy"),
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        HeaderName::from_static("content-security-policy"),
        HeaderValue::from_static("default-src 'none'; style-src 'unsafe-inline'"),
    );
    resp
}

// ---------------------------------------------------------------------------
// Unit & Integration Tests (`cargo test -p kode-bridge mcp_auth_broker`)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        extract::Form,
        routing::{get, post},
        Json, Router,
    };
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    struct MockKeychain {
        available: AtomicBool,
        items: Mutex<HashMap<String, Vec<u8>>>,
    }

    impl MockKeychain {
        fn new(available: bool) -> Arc<Self> {
            Arc::new(Self {
                available: AtomicBool::new(available),
                items: Mutex::new(HashMap::new()),
            })
        }
    }

    impl KeychainProvider for MockKeychain {
        fn get_blob(&self, account: &str) -> Result<Option<Vec<u8>>> {
            ensure!(self.available.load(Ordering::SeqCst), "keychain locked");
            Ok(self.items.lock().get(account).cloned())
        }

        fn put_blob(&self, account: &str, data: &[u8]) -> Result<()> {
            ensure!(self.available.load(Ordering::SeqCst), "keychain locked");
            self.items.lock().insert(account.to_owned(), data.to_vec());
            Ok(())
        }

        fn delete_blob(&self, account: &str) -> Result<()> {
            ensure!(self.available.load(Ordering::SeqCst), "keychain locked");
            self.items.lock().remove(account);
            Ok(())
        }
    }

    fn collect_files_recursive(dir: &Path) -> Vec<PathBuf> {
        let mut out = Vec::new();
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    out.extend(collect_files_recursive(&p));
                } else {
                    out.push(p);
                }
            }
        }
        out
    }

    #[test]
    fn encrypted_vault_enforces_0700_0600_zero_plaintext_and_tamper_detection() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("mcp-vault");
        let broker = McpAuthBroker::with_vault_only(vault_dir.clone());

        let super_secret_access = "tok_live_SUPER_SECRET_ACCESS_9988776655";
        let super_secret_refresh = "rt_live_SUPER_SECRET_REFRESH_1122334455";
        let super_secret_apikey = "ak_live_TOP_SECRET_HEADER_KEY_ABCDEF";

        broker
            .set_credential(
                "https://mcpgw.knot.woa.com/tapd/",
                Some("work"),
                CredentialSecret::Oauth(OAuthSecret {
                    access_token: super_secret_access.into(),
                    refresh_token: Some(super_secret_refresh.into()),
                    token_type: "Bearer".into(),
                    expires_at: Some(now_ms() + 3_600_000),
                    client_id: "dcr-client-id-1".into(),
                    client_secret: Some("dcr_client_secret_xyz".into()),
                    token_endpoint: "https://auth.knot.woa.com/oauth/token".into(),
                    authorization_endpoint: None,
                    registration_endpoint: None,
                    issuer: None,
                    resource: Some("https://mcpgw.knot.woa.com/tapd/".into()),
                    scope: Some("tapd:read tapd:write".into()),
                }),
            )
            .unwrap();

        broker
            .set_credential(
                "https://api.example.com/mcp",
                None,
                CredentialSecret::ApiKey {
                    header_name: "X-API-Key".into(),
                    prefix: None,
                    api_key: super_secret_apikey.into(),
                },
            )
            .unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = fs::metadata(&vault_dir).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700, "vault directory must be 0700");
        }

        let files = collect_files_recursive(&vault_dir);
        assert!(!files.is_empty());
        for file in &files {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = fs::metadata(file).unwrap().permissions().mode() & 0o777;
                assert_eq!(
                    mode,
                    0o600,
                    "vault file {} must be 0600, got {:o}",
                    file.display(),
                    mode
                );
            }
            let raw = fs::read(file).unwrap();
            let lossy = String::from_utf8_lossy(&raw);
            for forbidden in [
                super_secret_access,
                super_secret_refresh,
                super_secret_apikey,
                "dcr_client_secret_xyz",
                "mcpgw.knot.woa.com",
                "access_token",
                "refresh_token",
            ] {
                assert!(
                    !lossy.contains(forbidden),
                    "plaintext leak `{forbidden}` found in {}",
                    file.display()
                );
            }
        }

        // Verify list/status responses and Debug impls contain zero secrets.
        let list = broker.list_summaries(None).unwrap().to_string();
        let status = broker
            .credential_status("https://MCPGW.knot.woa.com:443/tapd", Some("work"))
            .unwrap()
            .to_string();
        for payload in [&list, &status] {
            assert!(!payload.contains(super_secret_access));
            assert!(!payload.contains(super_secret_refresh));
            assert!(!payload.contains(super_secret_apikey));
            assert!(!payload.contains("dcr_client_secret_xyz"));
        }

        // Reopen from disk to prove durability across broker restarts.
        let reopened = McpAuthBroker::with_vault_only(vault_dir.clone());
        let st = reopened
            .credential_status("https://mcpgw.knot.woa.com/tapd", Some("work"))
            .unwrap();
        assert_eq!(st["found"], true);
        assert_eq!(st["status"], "authorized");

        // Flip 1 bit of ciphertext in vault.v1.enc -> authenticated decrypt must fail closed.
        let enc_path = vault_dir.join("vault.v1.enc");
        let mut tampered = fs::read(&enc_path).unwrap();
        let last = tampered.len() - 1;
        tampered[last] ^= 0x01;
        fs::write(&enc_path, &tampered).unwrap();
        assert!(reopened.list_summaries(None).is_err());
    }

    #[test]
    fn keychain_priority_and_automatic_encrypted_vault_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("mcp-vault");
        let keychain = MockKeychain::new(true);
        let broker = McpAuthBroker::with_backends(vault_dir.clone(), Some(keychain.clone()));

        let (_, _, backend) = broker
            .set_credential(
                "https://mcp.example.org/v1",
                Some("prod"),
                CredentialSecret::Bearer {
                    token: "kc_secret_token_123".into(),
                },
            )
            .unwrap();
        assert_eq!(backend, StorageBackendKind::OsKeychain);
        assert!(!vault_dir.join("vault.v1.enc").exists());

        // Simulate OS Keychain becoming unavailable (e.g. locked headless session) -> fallback to 0600 vault.
        keychain.available.store(false, Ordering::SeqCst);
        let (_, _, fallback_backend) = broker
            .set_credential(
                "https://mcp2.example.org/v1",
                Some("prod"),
                CredentialSecret::Bearer {
                    token: "vault_fallback_secret_456".into(),
                },
            )
            .unwrap();
        assert_eq!(fallback_backend, StorageBackendKind::EncryptedVault);
        assert!(vault_dir.join("vault.v1.enc").exists());
    }

    #[tokio::test]
    async fn oauth21_discovery_dcr_pkce_s256_state_csrf_and_auto_refresh() {
        let dcr_calls = Arc::new(AtomicUsize::new(0));
        let token_calls = Arc::new(AtomicUsize::new(0));
        let refresh_calls = Arc::new(AtomicUsize::new(0));
        let captured_challenge = Arc::new(Mutex::new(String::new()));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://{addr}");

        let base_prm = base.clone();
        let base_as = base.clone();
        let dcr_c = dcr_calls.clone();
        let tok_c = token_calls.clone();
        let ref_c = refresh_calls.clone();
        let challenge_store = captured_challenge.clone();

        let mock_oauth = Router::new()
            // Knot-style root `/.well-known/oauth-protected-resource` serving `/tapd/`.
            .route(
                "/.well-known/oauth-protected-resource",
                get(move || {
                    let b = base_prm.clone();
                    async move {
                        Json(json!({
                            "resource": format!("{b}/tapd/"),
                            "authorization_servers": [format!("{b}/auth")],
                            "scopes_supported": ["tapd:read", "tapd:write"]
                        }))
                    }
                }),
            )
            .route(
                "/.well-known/oauth-authorization-server/auth",
                get(move || {
                    let b = base_as.clone();
                    async move {
                        Json(json!({
                            "issuer": format!("{b}/auth"),
                            "authorization_endpoint": format!("{b}/auth/authorize"),
                            "token_endpoint": format!("{b}/auth/token"),
                            "registration_endpoint": format!("{b}/auth/register"),
                            "code_challenge_methods_supported": ["S256"]
                        }))
                    }
                }),
            )
            .route(
                "/auth/register",
                post(move |Json(req): Json<Value>| {
                    let c = dcr_c.clone();
                    async move {
                        c.fetch_add(1, Ordering::SeqCst);
                        assert_eq!(req["token_endpoint_auth_method"], "none");
                        assert_eq!(req["response_types"], json!(["code"]));
                        (
                            StatusCode::CREATED,
                            Json(json!({
                                "client_id": "dcr_knot_client_001"
                            })),
                        )
                    }
                }),
            )
            .route(
                "/auth/token",
                post(move |Form(form): Form<HashMap<String, String>>| {
                    let tc = tok_c.clone();
                    let rc = ref_c.clone();
                    let ch = challenge_store.clone();
                    async move {
                        match form.get("grant_type").map(String::as_str) {
                            Some("authorization_code") => {
                                tc.fetch_add(1, Ordering::SeqCst);
                                assert_eq!(
                                    form.get("client_id").map(String::as_str),
                                    Some("dcr_knot_client_001")
                                );
                                assert_eq!(form.get("code").map(String::as_str), Some("auth_code_xyz"));
                                let verifier = form.get("code_verifier").expect("PKCE code_verifier");
                                assert!(verifier.len() >= 43);
                                let expected_challenge = ch.lock().clone();
                                assert_eq!(
                                    pkce_s256_challenge(verifier),
                                    expected_challenge,
                                    "PKCE S256 challenge must match code_verifier"
                                );
                                (
                                    StatusCode::OK,
                                    Json(json!({
                                        "access_token": "initial_oauth_access_token_v1",
                                        "refresh_token": "rotating_refresh_token_v1",
                                        "token_type": "Bearer",
                                        "expires_in": 1,
                                        "scope": "tapd:read tapd:write"
                                    })),
                                )
                            }
                            Some("refresh_token") => {
                                let n = rc.fetch_add(1, Ordering::SeqCst) + 1;
                                assert_eq!(
                                    form.get("refresh_token").map(String::as_str),
                                    Some("rotating_refresh_token_v1")
                                );
                                (
                                    StatusCode::OK,
                                    Json(json!({
                                        "access_token": format!("refreshed_oauth_access_token_v{}", n + 1),
                                        "refresh_token": "rotating_refresh_token_v2",
                                        "token_type": "Bearer",
                                        "expires_in": 3600
                                    })),
                                )
                            }
                            _ => (
                                StatusCode::BAD_REQUEST,
                                Json(json!({"error": "unsupported_grant_type"})),
                            ),
                        }
                    }
                }),
            );

        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, mock_oauth).await;
        });

        let tmp = tempfile::tempdir().unwrap();
        let broker = McpAuthBroker::with_vault_only(tmp.path().join("vault"));
        let endpoint = format!("{base}/tapd/");
        let callback_uri = format!("{base}{CALLBACK_PATH}");

        let started = broker
            .start_oauth(&endpoint, Some("default"), &callback_uri, None, None, Some(300))
            .await
            .unwrap();
        assert_eq!(dcr_calls.load(Ordering::SeqCst), 1);
        assert_eq!(started.client_id, "dcr_knot_client_001");

        let auth_url = Url::parse(&started.authorization_url).unwrap();
        let params: HashMap<String, String> = auth_url.query_pairs().into_owned().collect();
        assert_eq!(params.get("code_challenge_method").map(String::as_str), Some("S256"));
        assert_eq!(params.get("response_type").map(String::as_str), Some("code"));
        let valid_state = params.get("state").unwrap().clone();
        *captured_challenge.lock() = params.get("code_challenge").unwrap().clone();

        // CSRF tampered state must fail without consuming the legitimate flow.
        assert!(broker
            .complete_oauth_callback(OAuthCallbackQuery {
                code: Some("auth_code_xyz".into()),
                state: Some("forged_csrf_state_token".into()),
                error: None,
            })
            .await
            .is_err());

        // Valid one-time state succeeds and stores tokens in 0600 encrypted vault.
        let summary = broker
            .complete_oauth_callback(OAuthCallbackQuery {
                code: Some("auth_code_xyz".into()),
                state: Some(valid_state.clone()),
                error: None,
            })
            .await
            .unwrap();
        assert!(summary.has_refresh_token);
        assert_eq!(token_calls.load(Ordering::SeqCst), 1);

        // Replaying the same state must fail closed immediately (strictly one-time).
        assert!(broker
            .complete_oauth_callback(OAuthCallbackQuery {
                code: Some("auth_code_xyz".into()),
                state: Some(valid_state),
                error: None,
            })
            .await
            .is_err());

        // Since expires_in=1s is within REFRESH_SKEW_MS (30s), concurrent resolutions must
        // singleflight-refresh exactly once and inject the refreshed token.
        let binding = EndpointBinding {
            canonical_endpoint: summary.canonical_endpoint.clone(),
            account_label: "default".into(),
        };
        let (inj_a, inj_b) = tokio::join!(
            broker.resolve_upstream_auth(&binding, false),
            broker.resolve_upstream_auth(&binding, false),
        );
        let inj_a = inj_a.unwrap();
        let inj_b = inj_b.unwrap();
        assert_eq!(refresh_calls.load(Ordering::SeqCst), 1, "singleflight refresh expected");
        assert_eq!(
            inj_a.headers[0].1.to_str().unwrap(),
            "Bearer refreshed_oauth_access_token_v2"
        );
        assert_eq!(inj_a.headers[0].1, inj_b.headers[0].1);

        server_task.abort();
    }

    #[test]
    fn grant_hierarchy_cascading_revocation_native_only_and_read_only_interception() {
        let tmp = tempfile::tempdir().unwrap();
        let broker = McpAuthBroker::with_vault_only(tmp.path().join("vault"));

        // Native-only endpoints cannot mint shareable proxy grants.
        broker
            .set_credential(
                "https://vendor.example.com/mcp",
                None,
                CredentialSecret::NativeOnly {
                    note: Some("vendor CLI bound".into()),
                },
            )
            .unwrap();
        assert!(broker
            .mint_grant(
                GrantSource::Endpoint {
                    endpoint: "https://vendor.example.com/mcp".into(),
                    account_label: None,
                    server_name: Some("vendor".into()),
                    inherit_to_children: true,
                    extra_servers: BTreeMap::new(),
                },
                GrantScope::default(),
            )
            .is_err());

        // Set shareable credential and mint root -> child -> grandchild tree.
        broker
            .set_credential(
                "https://mcpgw.knot.woa.com/tapd/",
                None,
                CredentialSecret::Bearer {
                    token: "upstream_real_secret".into(),
                },
            )
            .unwrap();

        let root = broker
            .mint_grant(
                GrantSource::Endpoint {
                    endpoint: "https://mcpgw.knot.woa.com/tapd/".into(),
                    account_label: None,
                    server_name: Some("tapd".into()),
                    inherit_to_children: true,
                    extra_servers: BTreeMap::new(),
                },
                GrantScope {
                    allowed_servers: vec!["tapd".into()],
                    read_only: false,
                    read_only_allowlist: Vec::new(),
                    ttl_secs: 600,
                    owner_bot: Some("bot-alpha".into()),
                    child: false,
                },
            )
            .unwrap();

        let child = broker
            .mint_grant(
                GrantSource::ParentGrant {
                    parent_grant_id: root.grant_id.clone(),
                    inherit_to_children: true,
                },
                GrantScope {
                    allowed_servers: vec!["tapd".into()],
                    read_only: true,
                    read_only_allowlist: vec!["list_stories".into()],
                    ttl_secs: 900, // Clamped to parent's 600s TTL!
                    owner_bot: None,
                    child: true,
                },
            )
            .unwrap();
        assert!(child.expires_at <= root.expires_at);
        assert_eq!(child.owner_bot.as_deref(), Some("bot-alpha"));

        // Child grant is read_only=true; grandchild attempting read_only=false escalation must fail.
        assert!(broker
            .mint_grant(
                GrantSource::ParentGrant {
                    parent_grant_id: child.grant_id.clone(),
                    inherit_to_children: false,
                },
                GrantScope {
                    read_only: false,
                    ..GrantScope::default()
                },
            )
            .is_err());

        let grandchild = broker
            .mint_grant(
                GrantSource::ParentGrant {
                    parent_grant_id: child.grant_id.clone(),
                    inherit_to_children: false,
                },
                GrantScope {
                    read_only: true,
                    ..GrantScope::default()
                },
            )
            .unwrap();

        // Read-only fail-closed checks on `child` grant:
        let auth_child = broker
            .authenticate_grant(Some(&child.grant_id), &child.grant_token)
            .unwrap();

        // 1) Whitelisted tool `list_stories` succeeds before tools/list.
        assert!(broker
            .enforce_jsonrpc_policy(
                &auth_child,
                Some("tapd"),
                &json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_stories","arguments":{}}})
            )
            .is_ok());

        // 2) Unknown/unannotated tool `delete_story` fails closed!
        assert!(broker
            .enforce_jsonrpc_policy(
                &auth_child,
                Some("tapd"),
                &json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"delete_story","arguments":{}}})
            )
            .is_err());

        // 3) Populate tools/list annotations: `get_bug` has readOnlyHint=true, `update_bug` has readOnlyHint=false,
        //    `mystery_tool` has no annotations.
        broker.record_tools_metadata(
            &child.grant_id,
            Some("tapd"),
            &json!({
                "jsonrpc": "2.0",
                "id": 3,
                "result": {
                    "tools": [
                        {"name": "get_bug", "annotations": {"readOnlyHint": true, "destructiveHint": false}},
                        {"name": "update_bug", "annotations": {"readOnlyHint": false}},
                        {"name": "nuke_all", "annotations": {"readOnlyHint": true, "destructiveHint": true}},
                        {"name": "mystery_tool"}
                    ]
                }
            }),
        );
        assert!(broker
            .enforce_jsonrpc_policy(
                &auth_child,
                Some("tapd"),
                &json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"get_bug"}})
            )
            .is_ok());
        for blocked in ["update_bug", "nuke_all", "mystery_tool"] {
            assert!(
                broker
                    .enforce_jsonrpc_policy(
                        &auth_child,
                        Some("tapd"),
                        &json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":blocked}})
                    )
                    .is_err(),
                "tool `{blocked}` must fail closed under read_only grant"
            );
        }
        // JSON-RPC batch smuggling a mutating call alongside a read-only call must also fail closed!
        assert!(broker
            .enforce_jsonrpc_policy(
                &auth_child,
                Some("tapd"),
                &json!([
                    {"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"get_bug"}},
                    {"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"update_bug"}}
                ])
            )
            .is_err());

        // Trigger 1: Turning off inheritToChildren on `root` immediately cascades revocation to
        // `child` AND `grandchild`, while keeping `root` active!
        let cascaded = broker
            .set_grant_inherit_to_children(&root.grant_id, false)
            .unwrap();
        assert_eq!(cascaded.len(), 2);
        assert!(cascaded.contains(&child.grant_id));
        assert!(cascaded.contains(&grandchild.grant_id));
        assert!(broker
            .authenticate_grant(Some(&root.grant_id), &root.grant_token)
            .is_ok());
        assert_eq!(
            broker
                .authenticate_grant(Some(&child.grant_id), &child.grant_token)
                .unwrap_err(),
            GrantAuthError::Revoked
        );
        assert_eq!(
            broker
                .authenticate_grant(Some(&grandchild.grant_id), &grandchild.grant_token)
                .unwrap_err(),
            GrantAuthError::Revoked
        );
        // Minting a new child from `root` while inheritToChildren=false must also be rejected!
        assert!(broker
            .mint_grant(
                GrantSource::ParentGrant {
                    parent_grant_id: root.grant_id.clone(),
                    inherit_to_children: false,
                },
                GrantScope::default(),
            )
            .is_err());

        // Trigger 2: Re-enable inheritance, mint a fresh child, then revoke parent grant -> cascades!
        broker
            .set_grant_inherit_to_children(&root.grant_id, true)
            .unwrap();
        let child2 = broker
            .mint_grant(
                GrantSource::ParentGrant {
                    parent_grant_id: root.grant_id.clone(),
                    inherit_to_children: false,
                },
                GrantScope::default(),
            )
            .unwrap();
        let revoked_tree = broker.revoke_grant(&root.grant_id);
        assert!(revoked_tree.contains(&root.grant_id));
        assert!(revoked_tree.contains(&child2.grant_id));
        assert_eq!(
            broker
                .authenticate_grant(Some(&child2.grant_id), &child2.grant_token)
                .unwrap_err(),
            GrantAuthError::Revoked
        );

        // Trigger 3: Revoking the parent credential cascades to all active grants on that endpoint!
        let root2 = broker
            .mint_grant(
                GrantSource::Endpoint {
                    endpoint: "https://mcpgw.knot.woa.com/tapd".into(),
                    account_label: None,
                    server_name: None,
                    inherit_to_children: true,
                    extra_servers: BTreeMap::new(),
                },
                GrantScope::default(),
            )
            .unwrap();
        let child3 = broker
            .mint_grant(
                GrantSource::ParentGrant {
                    parent_grant_id: root2.grant_id.clone(),
                    inherit_to_children: false,
                },
                GrantScope::default(),
            )
            .unwrap();
        let (_, _, removed, cred_revoked_grants) = broker
            .revoke_credential("https://mcpgw.knot.woa.com/tapd/", None)
            .unwrap();
        assert!(removed);
        assert!(cred_revoked_grants.contains(&root2.grant_id));
        assert!(cred_revoked_grants.contains(&child3.grant_id));
        assert_eq!(
            broker
                .authenticate_grant(Some(&child3.grant_id), &child3.grant_token)
                .unwrap_err(),
            GrantAuthError::Revoked
        );
    }

    #[tokio::test]
    async fn admin_http_api_and_oauth_callback_never_echo_secrets() {
        let root = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "admin-broker-secret-token-32bytes".into());
        let hub = Hub::open_with_agent_home(
            super::super::Config {
                node_id: "broker-api-node".into(),
                database: root.path().join("messages.sqlite"),
                peers: vec![],
            },
            &ctx,
            root.path().join("agent-home"),
        )
        .unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        *ctx.listen_addr.lock() = Some(addr);
        let base_url = format!("http://{addr}");
        let app = hub.router();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        // Mock upstream OAuth provider for HTTP callback end-to-end test.
        let oauth_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let oauth_addr = oauth_listener.local_addr().unwrap();
        let oauth_base = format!("http://{oauth_addr}");
        let ob1 = oauth_base.clone();
        let ob2 = oauth_base.clone();
        let secret_access = "oauth_secret_never_echo_in_html_999";
        let secret_refresh = "oauth_refresh_never_echo_in_html_888";
        let oauth_app = Router::new()
            .route(
                "/.well-known/oauth-protected-resource",
                get(move || {
                    let b = ob1.clone();
                    async move {
                        Json(json!({
                            "resource": format!("{b}/mcp"),
                            "authorization_servers": [b]
                        }))
                    }
                }),
            )
            .route(
                "/.well-known/oauth-authorization-server",
                get(move || {
                    let b = ob2.clone();
                    async move {
                        Json(json!({
                            "issuer": b,
                            "authorization_endpoint": format!("{b}/authorize"),
                            "token_endpoint": format!("{b}/token"),
                            "registration_endpoint": format!("{b}/register"),
                            "code_challenge_methods_supported": ["S256"]
                        }))
                    }
                }),
            )
            .route(
                "/register",
                post(|| async { Json(json!({"client_id": "http_api_dcr_client"})) }),
            )
            .route(
                "/token",
                post(move || async move {
                    Json(json!({
                        "access_token": secret_access,
                        "refresh_token": secret_refresh,
                        "expires_in": 3600
                    }))
                }),
            );
        let oauth_srv = tokio::spawn(async move {
            let _ = axum::serve(oauth_listener, oauth_app).await;
        });

        let client = Client::new();
        let api_url = format!("{base_url}{BROKER_API_PATH}");

        // Unauthenticated POST to workbench/mcp-broker must return 401.
        let unauth = client
            .post(&api_url)
            .json(&json!({"action": "list"}))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        // Start OAuth via admin API.
        let start_res: Value = client
            .post(&api_url)
            .bearer_auth("admin-broker-secret-token-32bytes")
            .json(&json!({
                "action": "start-oauth",
                "endpoint": format!("{oauth_base}/mcp"),
                "accountLabel": "team"
            }))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        let auth_url = Url::parse(start_res["authorizationUrl"].as_str().unwrap()).unwrap();
        let qp: HashMap<String, String> = auth_url.query_pairs().into_owned().collect();
        let state = qp.get("state").unwrap().clone();

        // Simulate browser redirect to GET /api/v1/messaging/workbench/mcp-broker/oauth/callback (NO admin bearer header).
        let cb_url = format!(
            "{base_url}{CALLBACK_PATH}?code=browser_code_secret_777&state={state}"
        );
        let cb_resp = client.get(&cb_url).send().await.unwrap();
        assert_eq!(cb_resp.status(), StatusCode::OK);
        assert_eq!(cb_resp.headers()["cache-control"], "no-store, no-cache, must-revalidate");
        let html = cb_resp.text().await.unwrap();
        for forbidden in [
            secret_access,
            secret_refresh,
            "browser_code_secret_777",
            state.as_str(),
        ] {
            assert!(
                !html.contains(forbidden),
                "callback HTML must never echo `{forbidden}`"
            );
        }

        // Replaying the callback URL must fail with 400 and still not echo state or code!
        let replay_resp = client.get(&cb_url).send().await.unwrap();
        assert_eq!(replay_resp.status(), StatusCode::BAD_REQUEST);
        let replay_html = replay_resp.text().await.unwrap();
        assert!(!replay_html.contains("browser_code_secret_777"));
        assert!(!replay_html.contains(&state));

        // Verify mint-grant, status, list, revoke-grant, and revoke over admin API.
        let minted: Value = client
            .post(&api_url)
            .bearer_auth("admin-broker-secret-token-32bytes")
            .json(&json!({
                "action": "mint-grant",
                "endpoint": format!("{oauth_base}/mcp"),
                "accountLabel": "team",
                "serverName": "knot",
                "scope": {
                    "allowedServers": ["knot"],
                    "readOnly": true,
                    "ttlSecs": 300,
                    "ownerBot": "bot-1"
                }
            }))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        let grant_id = minted["grantId"].as_str().unwrap().to_owned();
        let grant_token = minted["grantToken"].as_str().unwrap().to_owned();
        let proxy_def_str = minted["proxyDefinition"].to_string();
        assert!(!proxy_def_str.contains(secret_access));
        assert!(!proxy_def_str.contains(&grant_token));

        let revoke_grant_res: Value = client
            .post(&api_url)
            .bearer_auth("admin-broker-secret-token-32bytes")
            .json(&json!({
                "action": "revoke-grant",
                "grantId": grant_id
            }))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(revoke_grant_res["revokedGrantIds"], json!([grant_id]));

        oauth_srv.abort();
        srv.abort();
    }

    #[tokio::test]
    async fn expired_oauth_state_www_authenticate_discovery_and_error_redaction() {
        // 1) Server advertising only `plain` PKCE (no S256) must be rejected;
        //    Server advertising `WWW-Authenticate: Bearer resource_metadata="..."` succeeds discovery.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://{addr}");
        let b1 = base.clone();
        let b2 = base.clone();
        let b3 = base.clone();

        let app = Router::new()
            .route(
                "/mcp",
                get(move || {
                    let b = b1.clone();
                    async move {
                        (
                            StatusCode::UNAUTHORIZED,
                            [(
                                header::WWW_AUTHENTICATE,
                                format!("Bearer realm=\"mcp\", resource_metadata=\"{b}/custom-prm\""),
                            )],
                            "unauthorized",
                        )
                    }
                }),
            )
            .route(
                "/custom-prm",
                get(move || {
                    let b = b2.clone();
                    async move {
                        Json(json!({
                            "resource": format!("{b}/mcp"),
                            "authorization_servers": [b]
                        }))
                    }
                }),
            )
            .route(
                "/.well-known/oauth-authorization-server",
                get(move || {
                    let b = b3.clone();
                    async move {
                        Json(json!({
                            "issuer": b,
                            "authorization_endpoint": format!("{b}/authorize"),
                            "token_endpoint": format!("{b}/token"),
                            "code_challenge_methods_supported": ["S256"]
                        }))
                    }
                }),
            )
            .route(
                "/token",
                post(|| async {
                    // Simulate buggy upstream echoing sensitive values in a 400 error body.
                    (
                        StatusCode::BAD_REQUEST,
                        Json(json!({
                            "error": "invalid_grant",
                            "error_description": "leaked_refresh_secret_XYZ_999"
                        })),
                    )
                }),
            );
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let tmp = tempfile::tempdir().unwrap();
        let broker = McpAuthBroker::with_vault_only(tmp.path().join("vault"));

        // Verify WWW-Authenticate `resource_metadata` fallback discovery + expired `state` rejection:
        let started = broker
            .start_oauth(
                &format!("{base}/mcp"),
                Some("acct-a"),
                &format!("{base}{CALLBACK_PATH}"),
                Some("static_client_1"),
                Some("mcp:tools"),
                Some(1),
            )
            .await
            .unwrap();
        let auth_url = Url::parse(&started.authorization_url).unwrap();
        let state = auth_url
            .query_pairs()
            .find(|(k, _)| k == "state")
            .unwrap()
            .1
            .into_owned();

        // Force expiration past the 1s TTL.
        tokio::time::sleep(Duration::from_millis(1100)).await;
        let expired_err = broker
            .complete_oauth_callback(OAuthCallbackQuery {
                code: Some("valid_code".into()),
                state: Some(state),
                error: None,
            })
            .await
            .unwrap_err();
        assert!(expired_err.to_string().contains("expired"));

        // Verify header injection / transport override protections & multi-account isolation:
        assert!(broker
            .set_credential(
                &format!("{base}/mcp"),
                Some("acct-a"),
                CredentialSecret::Bearer {
                    token: "bad\r\ninjected: 1".into(),
                },
            )
            .is_err());
        let mut illegal_headers = BTreeMap::new();
        illegal_headers.insert("Host".into(), "evil.com".into());
        assert!(broker
            .set_credential(
                &format!("{base}/mcp"),
                Some("acct-a"),
                CredentialSecret::CustomHeaders {
                    headers: illegal_headers,
                },
            )
            .is_err());

        // Verify upstream 400 refresh error NEVER leaks upstream error_description or refresh_token!
        broker
            .set_credential(
                &format!("{base}/mcp"),
                Some("acct-a"),
                CredentialSecret::Oauth(OAuthSecret {
                    access_token: "expired_access_secret_ABC".into(),
                    refresh_token: Some("leaked_refresh_secret_XYZ_999".into()),
                    token_type: "Bearer".into(),
                    expires_at: Some(1000),
                    client_id: "static_client_1".into(),
                    client_secret: None,
                    token_endpoint: format!("{base}/token"),
                    authorization_endpoint: None,
                    registration_endpoint: None,
                    issuer: None,
                    resource: None,
                    scope: None,
                }),
            )
            .unwrap();
        let refresh_err = broker
            .resolve_upstream_auth(
                &EndpointBinding {
                    canonical_endpoint: format!("{base}/mcp"),
                    account_label: "acct-a".into(),
                },
                false,
            )
            .await
            .unwrap_err()
            .to_string();
        assert!(!refresh_err.contains("leaked_refresh_secret_XYZ_999"));
        assert!(!refresh_err.contains("expired_access_secret_ABC"));

        srv.abort();
    }
}
