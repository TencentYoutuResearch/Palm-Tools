//! Unified MCP Auth Broker: zero-plaintext credential hosting (OS Keychain with
//! `0700`/`0600` authenticated encrypted vault fallback), MCP OAuth 2.1
//! discovery + DCR + PKCE S256 + one-time `state` CSRF + singleflight auto-refresh,
//! and short-lived parent/child `grant_id` capability management with cascading
//! revocation and fail-closed `read_only` enforcement.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fmt,
    fs::{self, File, OpenOptions},
    future::Future,
    io::{Read, Write},
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    pin::Pin,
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
/// Maximum response body bytes accepted from PRM, AS metadata, DCR, and OAuth token endpoints.
pub const MAX_OAUTH_RESPONSE_BYTES: usize = 64 * 1024;
const OAUTH_HTTP_TIMEOUT: Duration = Duration::from_secs(20);
const DEFAULT_SERVER_KEY: &str = "";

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
// Endpoint, Server Identifier, SSRF / Domain Trust, & Header Validation
// ---------------------------------------------------------------------------

pub fn is_loopback_host(host: Option<&str>) -> bool {
    matches!(host, Some("127.0.0.1" | "localhost" | "[::1]"))
}

/// Validates a safe MCP `serverName` / `--server` identifier.
/// Rejects leading `-` (preventing CLI flag confusion like `--server --token=...`),
/// whitespace/CRLF, slashes, and path traversal tokens.
pub fn validate_server_identifier(raw: &str) -> Result<String> {
    ensure!(
        !raw.is_empty() && raw.len() <= 64 && raw == raw.trim(),
        "MCP server identifier must be 1..=64 non-whitespace characters"
    );
    ensure!(
        !raw.starts_with('-'),
        "MCP server identifier must not start with `-`"
    );
    let mut chars = raw.chars();
    let first = chars.next().unwrap();
    ensure!(
        first.is_ascii_alphanumeric() || first == '_',
        "MCP server identifier must start with an ASCII alphanumeric character or `_`"
    );
    ensure!(
        chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
            && !raw.contains(".."),
        "MCP server identifier contains invalid characters"
    );
    Ok(raw.to_owned())
}

/// Validates an MCP endpoint or local browser `redirect_uri` (where loopback `http://` is permitted).
pub fn validate_endpoint_or_redirect_url(raw: &str, label: &str) -> Result<Url> {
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
pub fn canonicalize_endpoint(raw: &str) -> Result<(String, String)> {
    let url = validate_endpoint_or_redirect_url(raw, "MCP endpoint")?;
    if !is_loopback_host(url.host_str()) {
        if let Some(ip) = parse_url_ip_literal(&url) {
            ensure!(
                !is_hard_blocked_ssrf_ip(ip),
                "MCP endpoint IP literal `{ip}` is forbidden (loopback/link-local/metadata/non-unicast)"
            );
        }
    }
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

fn parse_url_ip_literal(url: &Url) -> Option<IpAddr> {
    match url.host()? {
        url::Host::Ipv4(v4) => Some(IpAddr::V4(v4)),
        url::Host::Ipv6(v6) => Some(IpAddr::V6(v6)),
        url::Host::Domain(d) => d.parse::<IpAddr>().ok(),
    }
}

fn canonical_ipv4_or_v6(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V4(v4) => IpAddr::V4(v4),
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(v6),
        },
    }
}

/// Returns `true` for IPs that must NEVER be contacted on non-loopback OAuth flows:
/// loopback (`127.0.0.0/8`, `::1`), unspecified (`0.0.0.0/8`, `::`), link-local / cloud
/// metadata (`169.254.0.0/16`, `fe80::/10`, Alibaba metadata `100.100.100.200`),
/// multicast, broadcast, documentation, and reserved ranges.
pub fn is_hard_blocked_ssrf_ip(ip: IpAddr) -> bool {
    match canonical_ipv4_or_v6(ip) {
        IpAddr::V4(v4) => {
            let oct = v4.octets();
            v4.is_loopback()
                || v4.is_unspecified()
                || oct[0] == 0
                || v4.is_link_local()
                || v4.is_multicast()
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4 == Ipv4Addr::new(100, 100, 100, 200)
                || oct[0] >= 240
        }
        IpAddr::V6(v6) => {
            let seg = v6.segments();
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                // Link-local fe80::/10
                || (seg[0] & 0xffc0) == 0xfe80
                // Documentation 2001:db8::/32
                || (seg[0] == 0x2001 && seg[1] == 0x0db8)
        }
    }
}

/// Returns `true` for RFC1918 (`10/8`, `172.16/12`, `192.168/16`), CGNAT (`100.64/10`),
/// and IPv6 Unique Local (`fc00::/7`) intranet addresses.
pub fn is_private_intranet_ip(ip: IpAddr) -> bool {
    match canonical_ipv4_or_v6(ip) {
        IpAddr::V4(v4) => {
            let oct = v4.octets();
            v4.is_private() || (oct[0] == 100 && (oct[1] & 0xc0) == 64)
        }
        IpAddr::V6(v6) => (v6.segments()[0] & 0xfe00) == 0xfc00,
    }
}

const MULTI_TENANT_OR_DYNAMIC_SUFFIXES: &[&str] = &[
    // 4-label service-scoped multi-tenant cloud domains
    "blob.core.windows.net",
    "file.core.windows.net",
    "table.core.windows.net",
    "queue.core.windows.net",
    "dfs.core.windows.net",
    "web.core.windows.net",
    // 3-label service-scoped multi-tenant cloud domains
    "s3.amazonaws.com",
    "elb.amazonaws.com",
    "compute.amazonaws.com",
    "s3.amazonaws.com.cn",
    "elb.amazonaws.com.cn",
    "compute.amazonaws.com.cn",
    "storage.googleapis.com",
    "core.windows.net",
    "azure-api.net",
    "a.run.app",
    // 2-label (and .com.cn) multi-tenant cloud / hosting / dynamic DNS domains
    "amazonaws.com",
    "amazonaws.com.cn",
    "appspot.com",
    "web.app",
    "firebaseapp.com",
    "pages.dev",
    "workers.dev",
    "github.io",
    "gitlab.io",
    "githubusercontent.com",
    "netlify.app",
    "vercel.app",
    "azurewebsites.net",
    "cloudfront.net",
    "aliyuncs.com",
    "myqcloud.com",
    "herokuapp.com",
    "run.app",
    "cloudfunctions.net",
    "onrender.com",
    "fly.dev",
    "railway.app",
    "ngrok.io",
    "ngrok-free.app",
    "nip.io",
    "sslip.io",
    "xip.io",
];

const SECOND_LEVEL_PUBLIC_REGISTRIES: &[&str] = &[
    "com", "net", "org", "gov", "edu", "ac", "co", "or", "ne", "go", "mil", "gob", "NIC",
];

/// Minimum number of trailing DNS labels that constitute the public/untrusted suffix of `labels`.
/// Matches longest suffix first (`tail4` -> `tail3` -> `tail2`) so multi-level cloud service
/// domains (e.g. `s3.amazonaws.com`, `storage.googleapis.com`, `blob.core.windows.net`, and
/// regional endpoints like `s3.us-east-1.amazonaws.com` / `cos.ap-guangzhou.myqcloud.com`)
/// are never short-circuited by a shorter 2-label entry (`[P1-1]`).
fn public_suffix_label_count(labels: &[&str]) -> usize {
    let n = labels.len();
    if n < 2 {
        return n;
    }
    let last = labels[n - 1];
    let second_last = labels[n - 2];
    let tail2 = format!("{second_last}.{last}");

    // Regional multi-level cloud service suffixes (6-label, 5-label, 4-label & hyphenated patterns,
    // including `s3-fips.<region>.amazonaws.com` and `amazonaws.com.cn` China cloud regions).
    let aws_base_len = if n >= 3
        && labels[n - 3].eq_ignore_ascii_case("amazonaws")
        && second_last.eq_ignore_ascii_case("com")
        && last.eq_ignore_ascii_case("cn")
    {
        Some(3usize)
    } else if tail2.eq_ignore_ascii_case("amazonaws.com") {
        Some(2usize)
    } else {
        None
    };
    if let Some(base) = aws_base_len {
        if n >= base + 3 && labels[n - base - 2].eq_ignore_ascii_case("dualstack") {
            let svc = labels[n - base - 3].to_ascii_lowercase();
            if svc == "s3" || svc.starts_with("s3-") {
                return base + 3;
            }
        }
        if n >= base + 2 {
            let svc = labels[n - base - 2].to_ascii_lowercase();
            if svc == "s3"
                || svc.starts_with("s3-")
                || svc == "execute-api"
                || svc == "elb"
                || svc == "lambda-url"
                || svc == "compute"
            {
                return base + 2;
            }
        }
        if n >= base + 1 {
            let svc = labels[n - base - 1].to_ascii_lowercase();
            if svc == "s3"
                || svc.starts_with("s3-")
                || svc.starts_with("s3.")
                || svc == "elb"
                || svc == "compute"
            {
                return base + 1;
            }
        }
    }
    if n >= 4 && tail2.eq_ignore_ascii_case("myqcloud.com") {
        let svc = labels[n - 4];
        if svc.eq_ignore_ascii_case("cos")
            || svc.eq_ignore_ascii_case("file")
            || svc.eq_ignore_ascii_case("apigw")
        {
            return 4;
        }
    }
    if n >= 3 && tail2.eq_ignore_ascii_case("aliyuncs.com") {
        let svc = labels[n - 3].to_ascii_lowercase();
        if svc.starts_with("oss-") {
            return 3;
        }
    }

    // Longest-match-first scan across known multi-tenant and dynamic DNS suffixes.
    for k in (2..=n.min(6)).rev() {
        let candidate = labels[n - k..].join(".");
        if MULTI_TENANT_OR_DYNAMIC_SUFFIXES
            .iter()
            .any(|s| s.eq_ignore_ascii_case(&candidate))
        {
            return k;
        }
    }

    // Two-letter ccTLD with standard registry second-level domain (e.g. `.com.cn`, `.co.uk`, `.co.jp`).
    if last.len() == 2
        && last.chars().all(|c| c.is_ascii_alphabetic())
        && SECOND_LEVEL_PUBLIC_REGISTRIES
            .iter()
            .any(|s| s.eq_ignore_ascii_case(second_last))
    {
        return 2;
    }
    1
}

fn valid_dns_domain_labels(host: &str) -> Option<Vec<&str>> {
    let trimmed = host.trim_end_matches('.');
    if trimmed.is_empty() || trimmed.parse::<IpAddr>().is_ok() || trimmed.starts_with('[') {
        return None;
    }
    let labels: Vec<&str> = trimmed.split('.').collect();
    if labels.len() < 2 {
        return None;
    }
    for label in &labels {
        if label.is_empty()
            || label.len() > 63
            || label.starts_with('-')
            || label.ends_with('-')
            || !label
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-')
        {
            return None;
        }
    }
    if labels.last()?.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(labels)
}

/// Returns `true` iff `origin_host` and `target_host` are valid DNS hostnames that share a
/// registrable/corporate parent domain of at least 2 labels on exact DNS label boundaries
/// (e.g. `mcpgw.knot.woa.com` and `iam.it.woa.com` share `woa.com`, while `evil-woa.com` or
/// `other.co.uk` or `other.com.cn` are rejected).
pub fn shares_trusted_parent_domain(origin_host: &str, target_host: &str) -> bool {
    let origin_lower = origin_host.to_ascii_lowercase();
    let target_lower = target_host.to_ascii_lowercase();
    let (Some(a), Some(b)) = (
        valid_dns_domain_labels(&origin_lower),
        valid_dns_domain_labels(&target_lower),
    ) else {
        return false;
    };
    let mut common = 0usize;
    for (la, lb) in a.iter().rev().zip(b.iter().rev()) {
        if la == lb {
            common += 1;
        } else {
            break;
        }
    }
    let min_required = public_suffix_label_count(&a)
        .max(public_suffix_label_count(&b))
        .saturating_add(1)
        .max(2);
    common >= min_required
}

pub fn normalize_allowed_oauth_host(pattern: &str) -> Result<String> {
    let trimmed = pattern.trim().trim_end_matches('.').to_ascii_lowercase();
    ensure!(!trimmed.is_empty(), "allowed_oauth_hosts pattern cannot be empty");
    if let Some(suffix) = trimmed.strip_prefix('.') {
        let labels = valid_dns_domain_labels(suffix)
            .ok_or_else(|| anyhow!("invalid domain suffix `.{suffix}` in allowed_oauth_hosts"))?;
        ensure!(
            labels.len() > public_suffix_label_count(&labels),
            "allowed_oauth_hosts suffix `.{suffix}` cannot be a public TLD/suffix"
        );
        return Ok(format!(".{suffix}"));
    }
    if let Ok(ip) = trimmed.trim_matches(['[', ']']).parse::<IpAddr>() {
        ensure!(
            !is_hard_blocked_ssrf_ip(ip),
            "allowed_oauth_hosts cannot allowlist loopback/link-local/metadata IP `{ip}`"
        );
        return Ok(ip.to_string());
    }
    ensure!(
        valid_dns_domain_labels(&trimmed).is_some(),
        "invalid hostname `{trimmed}` in allowed_oauth_hosts"
    );
    Ok(trimmed)
}

fn host_matches_explicit_allowlist(target_host: &str, allowed_oauth_hosts: &[String]) -> bool {
    let target_norm = target_host
        .trim_matches(['[', ']'])
        .trim_end_matches('.')
        .to_ascii_lowercase();
    for pattern in allowed_oauth_hosts {
        let pat = pattern.trim().trim_end_matches('.').to_ascii_lowercase();
        if let Some(suffix) = pat.strip_prefix('.') {
            if target_norm == suffix || target_norm.ends_with(&format!(".{suffix}")) {
                return true;
            }
        } else if target_norm == pat {
            return true;
        }
    }
    false
}

/// Validates syntax, scheme (`https://` only unless `origin_endpoint` itself is loopback),
/// and host trust (`same_origin || allowed_oauth_hosts || shares_trusted_parent_domain`)
/// for an outbound OAuth URL (`resource_metadata`, `authorization_server`, `authorization_endpoint`,
/// `token_endpoint`, `registration_endpoint`).
pub fn validate_oauth_target_url(
    origin_endpoint: &Url,
    raw_target: &str,
    allowed_oauth_hosts: &[String],
    label: &str,
) -> Result<(Url, bool)> {
    let target = Url::parse(raw_target.trim()).with_context(|| format!("invalid {label} URL"))?;
    ensure!(
        target.username().is_empty() && target.password().is_none() && target.fragment().is_none(),
        "{label} URL must not embed credentials or fragments"
    );
    let target_host = target
        .host_str()
        .ok_or_else(|| anyhow!("{label} URL missing host"))?;
    let origin_host = origin_endpoint
        .host_str()
        .ok_or_else(|| anyhow!("MCP endpoint missing host"))?;

    let origin_is_loopback = is_loopback_host(Some(origin_host));
    if origin_is_loopback {
        ensure!(
            matches!(target.scheme(), "http" | "https") && is_loopback_host(Some(target_host)),
            "{label} for loopback MCP endpoint must remain on loopback"
        );
        return Ok((target, true));
    }

    // Non-loopback origin: strictly require `https://` and hard-reject loopback/link-local/metadata literals.
    ensure!(
        target.scheme() == "https",
        "{label} URL must use https:// (plain http:// is forbidden for non-loopback MCP endpoints)"
    );
    ensure!(
        !is_loopback_host(Some(target_host)),
        "{label} URL must not target loopback from a non-loopback MCP endpoint"
    );

    let same_origin = target.origin() == origin_endpoint.origin();
    let in_allowlist = host_matches_explicit_allowlist(target_host, allowed_oauth_hosts);
    let same_parent = shares_trusted_parent_domain(origin_host, target_host);

    if let Some(ip) = parse_url_ip_literal(&target) {
        ensure!(
            !is_hard_blocked_ssrf_ip(ip),
            "{label} IP `{ip}` is forbidden (loopback/link-local/metadata)"
        );
        if is_private_intranet_ip(ip) {
            ensure!(
                same_origin || in_allowlist,
                "{label} private IP literal `{ip}` is unauthorized; use same-origin or allowed_oauth_hosts"
            );
        }
    }

    let trusted_for_private_ip = same_origin || in_allowlist || same_parent;
    ensure!(
        trusted_for_private_ip,
        "{label} host `{target_host}` is outside `{origin_host}` trust boundary (must be same-origin, share a trusted corporate parent domain, or appear in allowed_oauth_hosts)"
    );

    Ok((target, trusted_for_private_ip))
}

/// Async DNS resolver abstraction so production resolves real DNS (and pins IPs per request
/// to defeat DNS-rebinding TOCTOU) while unit tests can deterministically simulate corporate
/// intranet private IPs (`mcpgw.knot.woa.com` -> `iam.it.woa.com` @ `10.x.x.x`) and SSRF attacks.
pub trait DnsResolver: Send + Sync {
    fn resolve<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<SocketAddr>>> + Send + 'a>>;
}

pub struct SystemDnsResolver;

impl DnsResolver for SystemDnsResolver {
    fn resolve<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<SocketAddr>>> + Send + 'a>> {
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host, port))
                .await
                .with_context(|| format!("DNS lookup failed for `{host}`"))?
                .collect();
            ensure!(!addrs.is_empty(), "DNS lookup returned no addresses for `{host}`");
            Ok(addrs)
        })
    }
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
    #[serde(default)]
    pub allowed_oauth_hosts: Vec<String>,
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
    pub fn to_public_summary(&self, generation: u64, active_grants: usize, now: u64) -> Value {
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
            "generation": generation,
            "scopes": scopes,
            "activeGrants": active_grants,
        })
    }
}

/// Versioned slot envelope persisted across OS Keychain and `EncryptedVault`.
/// Ordering by `(generation, updated_at)` prevents a temporarily unavailable Keychain
/// from rolling back to stale credentials or resurrecting a revoked credential after
/// Keychain recovery, and blocks in-flight OAuth refresh/callback futures from overwriting
/// a concurrent revocation.
#[derive(Clone, Serialize, Deserialize)]
pub(crate) enum SlotState {
    Active(StoredRecord),
    Revoked {
        canonical_endpoint: String,
        account_label: String,
    },
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct VersionedSlot {
    pub generation: u64,
    pub updated_at: u64,
    pub state: SlotState,
}

impl VersionedSlot {
    fn version_key(&self) -> (u64, u64) {
        (self.generation, self.updated_at)
    }

    fn decode_compat(bytes: &[u8]) -> Result<Self> {
        if let Ok(v) = serde_json::from_slice::<VersionedSlot>(bytes) {
            return Ok(v);
        }
        let legacy: StoredRecord =
            serde_json::from_slice(bytes).context("corrupted credential slot payload")?;
        Ok(VersionedSlot {
            generation: 1,
            updated_at: legacy.updated_at,
            state: SlotState::Active(legacy),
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
            bail!("Linux Secret Service session bus unavailable");
        }
        let status = std::process::Command::new("secret-tool")
            .args(["clear", "service", KEYCHAIN_SERVICE, "account", account])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .context("secret-tool unavailable")?;
        ensure!(status.success(), "Linux Secret Service delete failed");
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

/// Fallback encrypted file vault stored at `~/.kode/mcp-vault/` (dir mode `0700`, file mode `0600`).
///
/// ### Security Boundary & Threat Model (`[P2-8]`)
/// - **Primary credential tier** is always the OS Keychain (`SystemKeychain`: macOS Keychain,
///   Windows Credential Manager, Linux Secret Service).
/// - When no OS Keychain is reachable (e.g. unattended headless SSH host or container without
///   D-Bus Secret Service), `EncryptedVault` provides **OS user-permission isolation (`0700`
///   directory, `0600` files) + Encrypt-then-MAC (`KMV1`) tamper/integrity verification +
///   elimination of cleartext tokens/URLs on disk, logs, and CLI configuration files**.
/// - Because `vault.key` must reside in the same `0700` directory to support unattended
///   headless startup without interactive passphrases or pseudo-obfuscation, this fallback mode
///   is **not** designed to resist full-directory exfiltration (`vault.key` + `vault.v1.enc`)
///   by a process already running under the same OS UID.
/// - On macOS, both the vault directory and `vault.key` are marked `UF_HIDDEN` and tagged with
///   the Time Machine backup-exclusion extended attribute (`com.apple.metadata:com_apple_backup_excludeItem`)
///   on a best-effort basis to avoid unintended off-device backup copies.
pub struct EncryptedVault {
    dir: PathBuf,
}

#[derive(Default, Serialize, Deserialize)]
struct VaultState {
    #[serde(default)]
    slots: BTreeMap<String, VersionedSlot>,
    /// Legacy v0 compatibility map migrated transparently on read.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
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
        mark_exclude_from_backups(&self.dir);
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

    /// Loads or atomically initializes the local `0600` vault key (`vault.key`).
    /// Co-located with `vault.v1.enc` for unattended fallback integrity & zero-cleartext
    /// storage; relies on `0700`/`0600` OS DAC isolation rather than cross-directory key
    /// separation (see `EncryptedVault` threat model documentation).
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
            mark_exclude_from_backups(&key_path);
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
        mark_exclude_from_backups(&key_path);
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
        let mut state: VaultState =
            serde_json::from_slice(&plaintext).context("failed to deserialize MCP vault state")?;
        for (k, rec) in std::mem::take(&mut state.records) {
            state.slots.entry(k).or_insert(VersionedSlot {
                generation: 1,
                updated_at: rec.updated_at,
                state: SlotState::Active(rec),
            });
        }
        Ok(state)
    }

    fn write_state_locked(&self, state: &VaultState) -> Result<()> {
        let master = self.load_or_create_master_key()?;
        let plaintext = serde_json::to_vec(state)?;
        let envelope = vault_encrypt(&master, b"kode-mcp-vault-v1", &plaintext);
        let path = self.vault_file();
        write_private_atomic(&self.dir, &path, &envelope)?;
        mark_exclude_from_backups(&path);
        Ok(())
    }

    pub(crate) fn list_slots(&self) -> Result<BTreeMap<String, VersionedSlot>> {
        if !self.vault_file().exists() {
            return Ok(BTreeMap::new());
        }
        let _lock = self.lock_file()?;
        Ok(self.read_state_locked()?.slots)
    }

    pub(crate) fn get_slot(&self, slot_key: &str) -> Result<Option<VersionedSlot>> {
        if !self.vault_file().exists() {
            return Ok(None);
        }
        let _lock = self.lock_file()?;
        Ok(self.read_state_locked()?.slots.get(slot_key).cloned())
    }

    pub(crate) fn put_slot(&self, slot_key: &str, slot: &VersionedSlot) -> Result<()> {
        let _lock = self.lock_file()?;
        let mut state = self.read_state_locked()?;
        state.slots.insert(slot_key.to_owned(), slot.clone());
        self.write_state_locked(&state)
    }

    pub(crate) fn remove_slot(&self, slot_key: &str) -> Result<bool> {
        if !self.vault_file().exists() {
            return Ok(false);
        }
        let _lock = self.lock_file()?;
        let mut state = self.read_state_locked()?;
        let existed = state.slots.remove(slot_key).is_some();
        self.write_state_locked(&state)?;
        Ok(existed)
    }
}

#[cfg(target_os = "macos")]
fn mark_exclude_from_backups(path: &Path) {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    const UF_HIDDEN: libc::c_uint = 0x8000;
    const XATTR_BACKUP_EXCLUDE: &[u8] = b"com.apple.metadata:com_apple_backup_excludeItem\0";
    // Binary plist representation of `"com.apple.MobileBackup"` recognized by Time Machine (`tmutil isexcluded`).
    const MOBILE_BACKUP_BPLIST: &[u8] =
        b"bplist00_\x10\x16com.apple.MobileBackup\x08\x00\x00\x00\x00\x00\x00\x01\x01\x00\x00\x00\x00\x00\x00\x00\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00!";

    let Ok(c_path) = CString::new(path.as_os_str().as_bytes()) else {
        return;
    };
    unsafe {
        let _ = libc::chflags(c_path.as_ptr(), UF_HIDDEN);
        let _ = libc::setxattr(
            c_path.as_ptr(),
            XATTR_BACKUP_EXCLUDE.as_ptr().cast(),
            MOBILE_BACKUP_BPLIST.as_ptr().cast(),
            MOBILE_BACKUP_BPLIST.len(),
            0,
            libc::XATTR_NOFOLLOW,
        );
    }
}

#[cfg(not(target_os = "macos"))]
fn mark_exclude_from_backups(_path: &Path) {}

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
    generations: Mutex<HashMap<String, u64>>,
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
            generations: Mutex::new(HashMap::new()),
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

    /// Reads both Keychain (when reachable) and `EncryptedVault`, returning the slot with the
    /// highest `(generation, updated_at)` (`[P2-7]`), including `Revoked` tombstones.
    fn resolve_newest_slot_locked(&self, slot: &str) -> Result<Option<VersionedSlot>> {
        let vault_slot = self.vault.get_slot(slot)?;
        let mut kc_slot: Option<VersionedSlot> = None;
        let mut kc_online = false;

        if let Some(kc) = &self.keychain {
            match kc.get_blob(slot) {
                Ok(Some(bytes)) => {
                    kc_online = true;
                    kc_slot = Some(VersionedSlot::decode_compat(&bytes)?);
                }
                Ok(None) => {
                    kc_online = true;
                }
                Err(_) => {
                    *self.last_backend.lock() = StorageBackendKind::EncryptedVault;
                }
            }
        }

        let chosen = match (kc_slot, vault_slot) {
            (Some(k), Some(v)) => {
                if v.version_key() > k.version_key() {
                    // Vault holds a newer generation (or revocation tombstone) written while Keychain
                    // was degraded. Opportunistically heal Keychain so stale secrets never linger.
                    if let (true, Some(kc)) = (kc_online, &self.keychain) {
                        match &v.state {
                            SlotState::Active(_) => {
                                if let Ok(bytes) = serde_json::to_vec(&v) {
                                    if kc.put_blob(slot, &bytes).is_ok() {
                                        let mut idx =
                                            self.read_keychain_index(kc.as_ref()).unwrap_or_default();
                                        idx.insert(slot.to_owned());
                                        if self.write_keychain_index(kc.as_ref(), &idx).is_ok() {
                                            self.vault.remove_slot(slot).context(
                                                "failed to purge migrated fallback slot from MCP vault",
                                            )?;
                                        }
                                    }
                                }
                            }
                            SlotState::Revoked { .. } => {
                                let _ = kc.delete_blob(slot);
                            }
                        }
                    }
                    Some(v)
                } else {
                    // `[P3-1]` / `[P3-A]`: Keychain wins (`k >= v`); unconditionally purge any
                    // stale fallback slot from Vault (both stale `Active` and lower-generation
                    // `Revoked` tombstones) and propagate cleanup failures instead of ignoring them.
                    self.vault
                        .remove_slot(slot)
                        .context("failed to purge stale fallback slot from MCP vault")?;
                    if kc_online {
                        *self.last_backend.lock() = StorageBackendKind::OsKeychain;
                    }
                    Some(k)
                }
            }
            (Some(k), None) => {
                if kc_online {
                    *self.last_backend.lock() = StorageBackendKind::OsKeychain;
                }
                Some(k)
            }
            (None, Some(v)) => Some(v),
            (None, None) => None,
        };

        if let Some(ref s) = chosen {
            let mut gens = self.generations.lock();
            let entry = gens.entry(slot.to_owned()).or_insert(0);
            *entry = (*entry).max(s.generation);
        }
        Ok(chosen)
    }

    fn current_generation(&self, canonical_endpoint: &str, account_label: &str) -> Result<u64> {
        let _guard = self.io_lock.lock();
        let slot = slot_key(canonical_endpoint, account_label);
        let persisted = self
            .resolve_newest_slot_locked(&slot)?
            .map(|s| s.generation)
            .unwrap_or(0);
        let mem = self.generations.lock().get(&slot).copied().unwrap_or(0);
        Ok(persisted.max(mem))
    }

    fn next_generation_locked(&self, slot: &str) -> Result<u64> {
        let persisted = self
            .resolve_newest_slot_locked(slot)?
            .map(|s| s.generation)
            .unwrap_or(0);
        let mut gens = self.generations.lock();
        let next = persisted
            .max(gens.get(slot).copied().unwrap_or(0))
            .saturating_add(1);
        gens.insert(slot.to_owned(), next);
        Ok(next)
    }

    fn persist_active_slot_locked(
        &self,
        slot: &str,
        versioned: &VersionedSlot,
    ) -> Result<StorageBackendKind> {
        if let Some(kc) = &self.keychain {
            let serialized = serde_json::to_vec(versioned)?;
            if kc.put_blob(slot, &serialized).is_ok() {
                let mut idx = self.read_keychain_index(kc.as_ref()).unwrap_or_default();
                idx.insert(slot.to_owned());
                if self.write_keychain_index(kc.as_ref(), &idx).is_ok() {
                    self.vault
                        .remove_slot(slot)
                        .context("failed to purge superseded fallback slot from MCP vault")?;
                    *self.last_backend.lock() = StorageBackendKind::OsKeychain;
                    return Ok(StorageBackendKind::OsKeychain);
                }
                let _ = kc.delete_blob(slot);
            }
        }
        self.vault.put_slot(slot, versioned)?;
        *self.last_backend.lock() = StorageBackendKind::EncryptedVault;
        Ok(StorageBackendKind::EncryptedVault)
    }

    fn put_unconditional(
        &self,
        canonical_endpoint: &str,
        account_label: &str,
        record: &StoredRecord,
    ) -> Result<(u64, StorageBackendKind)> {
        let _guard = self.io_lock.lock();
        let slot = slot_key(canonical_endpoint, account_label);
        let gen = self.next_generation_locked(&slot)?;
        let versioned = VersionedSlot {
            generation: gen,
            updated_at: record.updated_at,
            state: SlotState::Active(record.clone()),
        };
        let backend = self.persist_active_slot_locked(&slot, &versioned)?;
        Ok((gen, backend))
    }

    /// Compare-and-swap write used by in-flight OAuth `refresh` and `oauth/callback` (`[P2-5]`):
    /// refuses to write if the slot's generation changed or a revocation tombstone was recorded
    /// while the network `.await` was in progress.
    fn put_if_generation_matches(
        &self,
        canonical_endpoint: &str,
        account_label: &str,
        expected_generation: u64,
        require_currently_active: bool,
        record: &StoredRecord,
    ) -> Result<(u64, StorageBackendKind)> {
        let _guard = self.io_lock.lock();
        let slot = slot_key(canonical_endpoint, account_label);
        let current = self.resolve_newest_slot_locked(&slot)?;
        let current_gen = current
            .as_ref()
            .map(|s| s.generation)
            .unwrap_or(0)
            .max(self.generations.lock().get(&slot).copied().unwrap_or(0));

        if current_gen != expected_generation {
            bail!("MCP credential was concurrently revoked or updated");
        }
        if require_currently_active {
            match current {
                Some(VersionedSlot {
                    state: SlotState::Active(_),
                    ..
                }) => {}
                _ => bail!("MCP credential was revoked before refresh completed"),
            }
        }

        let next_gen = current_gen.saturating_add(1);
        self.generations.lock().insert(slot.clone(), next_gen);
        let versioned = VersionedSlot {
            generation: next_gen,
            updated_at: record.updated_at,
            state: SlotState::Active(record.clone()),
        };
        let backend = self.persist_active_slot_locked(&slot, &versioned)?;
        Ok((next_gen, backend))
    }

    fn get_with_generation(
        &self,
        canonical_endpoint: &str,
        account_label: &str,
    ) -> Result<Option<(u64, StoredRecord)>> {
        let _guard = self.io_lock.lock();
        let slot = slot_key(canonical_endpoint, account_label);
        match self.resolve_newest_slot_locked(&slot)? {
            Some(VersionedSlot {
                generation,
                state: SlotState::Active(rec),
                ..
            }) => Ok(Some((generation, rec))),
            _ => Ok(None),
        }
    }

    fn get(&self, canonical_endpoint: &str, account_label: &str) -> Result<Option<StoredRecord>> {
        Ok(self
            .get_with_generation(canonical_endpoint, account_label)?
            .map(|(_, rec)| rec))
    }

    /// Atomically bumps generation, purges secrets from Keychain & Vault, records a secret-free
    /// tombstone when needed to mask any stale recovery source, and verifies neither Keychain nor
    /// Vault still yields an active credential (`[P2-5]`, `[P2-7]`). Never swallows delete errors.
    fn revoke_and_verify(
        &self,
        canonical_endpoint: &str,
        account_label: &str,
    ) -> Result<bool> {
        let _guard = self.io_lock.lock();
        let slot = slot_key(canonical_endpoint, account_label);
        let current = self.resolve_newest_slot_locked(&slot)?;
        let was_active = matches!(
            current,
            Some(VersionedSlot {
                state: SlotState::Active(_),
                ..
            })
        );
        let tombstone_gen = self.next_generation_locked(&slot)?;
        let tombstone = VersionedSlot {
            generation: tombstone_gen,
            updated_at: now_ms(),
            state: SlotState::Revoked {
                canonical_endpoint: canonical_endpoint.to_owned(),
                account_label: account_label.to_owned(),
            },
        };

        let mut kc_delete_err: Option<anyhow::Error> = None;
        if let Some(kc) = &self.keychain {
            match kc.delete_blob(&slot) {
                Ok(()) => {
                    if let Ok(mut idx) = self.read_keychain_index(kc.as_ref()) {
                        if idx.remove(&slot) {
                            self.write_keychain_index(kc.as_ref(), &idx)
                                .context("failed to update Keychain index during revocation")?;
                        }
                    }
                    let verify_kc = kc
                        .get_blob(&slot)
                        .context("failed to verify Keychain deletion")?;
                    ensure!(
                        verify_kc.is_none(),
                        "Keychain credential remained readable after delete"
                    );
                }
                Err(e) => {
                    kc_delete_err = Some(e);
                }
            }
        }

        // Write secret-free tombstone to Vault when Vault already exists OR when Keychain delete
        // failed (so a later Keychain unlock is masked by the higher-generation tombstone);
        // otherwise ensure Vault has no active record.
        if self.vault.vault_file().exists() || kc_delete_err.is_some() {
            self.vault
                .put_slot(&slot, &tombstone)
                .context("failed to persist revocation tombstone to MCP vault")?;
        }
        if let Some(v) = self
            .vault
            .get_slot(&slot)
            .context("failed to verify MCP vault revocation")?
        {
            ensure!(
                matches!(v.state, SlotState::Revoked { .. }),
                "MCP vault credential remained active after revocation"
            );
        }

        if let Some(err) = kc_delete_err {
            return Err(err.context("failed to delete credential from OS Keychain"));
        }

        Ok(was_active)
    }

    fn list(&self) -> Result<Vec<(u64, StoredRecord)>> {
        let _guard = self.io_lock.lock();
        let mut merged: BTreeMap<String, VersionedSlot> = self.vault.list_slots()?;

        if let Some(kc) = &self.keychain {
            if let Ok(idx) = self.read_keychain_index(kc.as_ref()) {
                *self.last_backend.lock() = StorageBackendKind::OsKeychain;
                for slot in idx {
                    if let Ok(Some(bytes)) = kc.get_blob(&slot) {
                        if let Ok(kc_ver) = VersionedSlot::decode_compat(&bytes) {
                            let existing_stale_vault =
                                merged.get(&slot).is_some_and(|existing| {
                                    kc_ver.version_key() >= existing.version_key()
                                });
                            let replace = merged
                                .get(&slot)
                                .is_none_or(|existing| kc_ver.version_key() >= existing.version_key());
                            if existing_stale_vault {
                                self.vault.remove_slot(&slot).context(
                                    "failed to purge stale fallback slot from MCP vault",
                                )?;
                            }
                            if replace {
                                merged.insert(slot, kc_ver);
                            }
                        }
                    }
                }
            }
        }

        let mut active = Vec::new();
        for (_, ver) in merged {
            if let SlotState::Active(rec) = ver.state {
                active.push((ver.generation, rec));
            }
        }
        Ok(active)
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
    started_generation: u64,
    allowed_oauth_hosts: Vec<String>,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_sync: Option<Value>,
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

fn parse_www_authenticate_resource_metadata(
    header_val: &str,
    origin_endpoint: &Url,
    allowed_oauth_hosts: &[String],
) -> Option<Url> {
    for part in header_val.split([',', ' ', ';']) {
        let trimmed = part.trim();
        if let Some(rest) = trimmed.strip_prefix("resource_metadata=") {
            let unquoted = rest.trim_matches('"');
            let (url, _) = validate_oauth_target_url(
                origin_endpoint,
                unquoted,
                allowed_oauth_hosts,
                "resource_metadata",
            )
            .ok()?;
            return Some(url);
        }
    }
    None
}

async fn read_bounded_json<T: serde::de::DeserializeOwned>(
    mut resp: reqwest::Response,
    max_bytes: usize,
    label: &str,
) -> Result<T> {
    if let Some(len) = resp.content_length() {
        ensure!(
            len <= max_bytes as u64,
            "{label} response Content-Length ({len}) exceeds {max_bytes}-byte limit"
        );
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|_| anyhow!("failed reading {label} response stream"))?
    {
        ensure!(
            buf.len().saturating_add(chunk.len()) <= max_bytes,
            "{label} response body exceeds {max_bytes}-byte limit"
        );
        buf.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&buf).map_err(|_| anyhow!("{label} returned invalid JSON"))
}

// ---------------------------------------------------------------------------
// Grant Model, Cascading Revocation, & Read-Only Tool Policy
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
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
    default_server_key: String,
    server_bindings: BTreeMap<String, EndpointBinding>,
    scope: GrantScope,
    /// Server-namespaced `(server_key -> set_of_exact_tool_names)` allowlist (`[P2-4]`).
    namespaced_allowlist: BTreeMap<String, BTreeSet<String>>,
    inherit_to_children: bool,
    created_at: u64,
    expires_at: u64,
    revoked: bool,
    /// Discovered standard MCP tool annotations per `server_key`: `exact_tool_name -> is_read_only_safe`.
    tool_annotations: HashMap<String, HashMap<String, bool>>,
}

#[derive(Clone, Debug)]
pub struct AuthenticatedGrant {
    pub grant_id: String,
    pub parent_grant_id: Option<String>,
    pub default_binding: EndpointBinding,
    pub default_server_key: String,
    pub server_bindings: BTreeMap<String, EndpointBinding>,
    pub scope: GrantScope,
    pub(crate) namespaced_allowlist: BTreeMap<String, BTreeSet<String>>,
    pub inherit_to_children: bool,
    pub expires_at: u64,
}

impl AuthenticatedGrant {
    /// Resolves `(EndpointBinding, canonical_server_key)` for `server_name` (`[P2-4]`, `[P3-11]`).
    pub fn resolve_target(&self, server_name: Option<&str>) -> Result<(EndpointBinding, String)> {
        if let Some(raw_name) = server_name.filter(|s| !s.is_empty()) {
            let name = validate_server_identifier(raw_name)?;
            if !self.scope.allowed_servers.is_empty()
                && !self.scope.allowed_servers.iter().any(|s| s == &name)
            {
                bail!("server `{name}` is outside this grant's allowed_servers scope");
            }
            if let Some(binding) = self.server_bindings.get(&name) {
                return Ok((binding.clone(), name));
            }
            if self.server_bindings.is_empty() && self.default_server_key.is_empty() {
                return Ok((self.default_binding.clone(), name));
            }
            bail!("unknown MCP server `{name}` for grant `{}`", self.grant_id);
        }

        if !self.scope.allowed_servers.is_empty() && !self.server_bindings.is_empty() {
            ensure!(
                !self.default_server_key.is_empty()
                    && self
                        .scope
                        .allowed_servers
                        .iter()
                        .any(|a| a == &self.default_server_key),
                "default server is not permitted by grant allowed_servers"
            );
        }
        Ok((self.default_binding.clone(), self.default_server_key.clone()))
    }

    pub fn resolve_binding(&self, server_name: Option<&str>) -> Result<EndpointBinding> {
        Ok(self.resolve_target(server_name)?.0)
    }
}

fn validate_exact_tool_name(raw: &str) -> Result<&str> {
    ensure!(
        !raw.is_empty()
            && raw.len() <= 128
            && raw == raw.trim()
            && !raw.chars().any(char::is_control),
        "invalid tool name `{raw}` (leading/trailing whitespace and control chars are forbidden)"
    );
    Ok(raw)
}

/// Parses `read_only_allowlist` entries into `(server_key -> BTreeSet<exact_tool_name>)`.
/// Supports `"server:tool"` or `"server/tool"` qualified syntax, and binds unqualified `"tool"`
/// entries strictly to the single target server when unambiguous (rejecting unqualified entries
/// on multi-server grants so allowlists never bleed across servers).
fn build_namespaced_allowlist(
    raw_allowlist: &[String],
    default_server_key: &str,
    server_bindings: &BTreeMap<String, EndpointBinding>,
    allowed_servers: &[String],
) -> Result<BTreeMap<String, BTreeSet<String>>> {
    let mut map: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    if raw_allowlist.is_empty() {
        return Ok(map);
    }

    let mut candidate_servers: BTreeSet<&str> = BTreeSet::new();
    if !allowed_servers.is_empty() {
        for s in allowed_servers {
            candidate_servers.insert(s.as_str());
        }
    } else if !server_bindings.is_empty() {
        for s in server_bindings.keys() {
            candidate_servers.insert(s.as_str());
        }
    } else if !default_server_key.is_empty() {
        candidate_servers.insert(default_server_key);
    }

    let unique_unqualified_server: Option<&str> = if candidate_servers.len() == 1 {
        candidate_servers.iter().next().copied()
    } else if candidate_servers.is_empty() {
        Some(DEFAULT_SERVER_KEY)
    } else {
        None
    };

    for entry in raw_allowlist {
        ensure!(
            !entry.is_empty() && entry == entry.trim(),
            "read_only_allowlist entry `{entry}` must not contain leading/trailing whitespace"
        );
        if let Some((srv_raw, tool_raw)) = entry
            .split_once(':')
            .or_else(|| entry.split_once('/'))
        {
            let srv = validate_server_identifier(srv_raw)?;
            let tool = validate_exact_tool_name(tool_raw)?;
            if !allowed_servers.is_empty() && !allowed_servers.iter().any(|a| a == &srv) {
                bail!("read_only_allowlist server `{srv}` is outside allowed_servers");
            }
            if !server_bindings.is_empty() && !server_bindings.contains_key(&srv) {
                bail!("read_only_allowlist references unknown server `{srv}`");
            }
            map.entry(srv).or_default().insert(tool.to_owned());
        } else {
            let tool = validate_exact_tool_name(entry)?;
            let target_srv = unique_unqualified_server.ok_or_else(|| {
                anyhow!(
                    "multi-server grant requires `server:tool` qualified entries in read_only_allowlist (`{tool}`)"
                )
            })?;
            map.entry(target_srv.to_owned())
                .or_default()
                .insert(tool.to_owned());
        }
    }
    Ok(map)
}

fn format_canonical_allowlist(map: &BTreeMap<String, BTreeSet<String>>) -> Vec<String> {
    let mut out = Vec::new();
    for (srv, tools) in map {
        for tool in tools {
            if srv.is_empty() {
                out.push(tool.clone());
            } else {
                out.push(format!("{srv}:{tool}"));
            }
        }
    }
    out
}

fn is_namespaced_allowlist_subset(
    child: &BTreeMap<String, BTreeSet<String>>,
    parent: &BTreeMap<String, BTreeSet<String>>,
) -> bool {
    child.iter().all(|(srv, tools)| {
        tools.is_empty()
            || parent
                .get(srv)
                .is_some_and(|p_tools| tools.is_subset(p_tools))
    })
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
    pub generation: u64,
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
            .field("generation", &self.generation)
            .finish()
    }
}

// ---------------------------------------------------------------------------
// Unified McpAuthBroker
// ---------------------------------------------------------------------------

pub struct McpAuthBroker {
    store: TieredCredentialStore,
    pepper: [u8; 32],
    dns: Arc<dyn DnsResolver>,
    pending_oauth: Mutex<Vec<PendingOAuthFlow>>,
    grants: Mutex<HashMap<String, GrantEntry>>,
    refresh_locks: Mutex<HashMap<(String, String), Arc<tokio::sync::Mutex<()>>>>,
    proxy: tokio::sync::Mutex<Option<super::mcp_proxy::McpProxyHandle>>,
    proxy_socket_dir: PathBuf,
    state_rev: std::sync::atomic::AtomicU64,
    oauth_notify: tokio::sync::Notify,
    hub: Mutex<Option<std::sync::Weak<Hub>>>,
    endpoint_server_names: Mutex<HashMap<(String, String), BTreeSet<String>>>,
    cli_sync_grants: Mutex<HashMap<(String, String, String), (String, String)>>,
    cli_sync_async_lock: tokio::sync::Mutex<()>,
    /// `[P2-5]`: Synchronous transaction lock serializing credential state verification + CLI
    /// proxy config file sync/removal against concurrent `revoke` / `NativeOnly` transitions.
    /// NEVER held across `.await`!
    cli_sync_tx_lock: Mutex<()>,
    cli_sync_mint_lock: Mutex<()>,
    last_cli_sync: Mutex<Option<Value>>,
}

impl McpAuthBroker {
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
        Self::with_backends_and_dns(vault_dir, keychain, Arc::new(SystemDnsResolver))
    }

    pub fn with_backends_and_dns(
        vault_dir: PathBuf,
        keychain: Option<Arc<dyn KeychainProvider>>,
        dns: Arc<dyn DnsResolver>,
    ) -> Arc<Self> {
        let proxy_socket_dir = vault_dir
            .parent()
            .unwrap_or(&vault_dir)
            .join("mcp-proxy");
        Arc::new(Self {
            store: TieredCredentialStore::new(vault_dir, keychain),
            pepper: csprng_bytes::<32>(),
            dns,
            pending_oauth: Mutex::new(Vec::new()),
            grants: Mutex::new(HashMap::new()),
            refresh_locks: Mutex::new(HashMap::new()),
            proxy: tokio::sync::Mutex::new(None),
            proxy_socket_dir,
            state_rev: std::sync::atomic::AtomicU64::new(1),
            oauth_notify: tokio::sync::Notify::new(),
            hub: Mutex::new(None),
            endpoint_server_names: Mutex::new(HashMap::new()),
            cli_sync_grants: Mutex::new(HashMap::new()),
            cli_sync_async_lock: tokio::sync::Mutex::new(()),
            cli_sync_tx_lock: Mutex::new(()),
            cli_sync_mint_lock: Mutex::new(()),
            last_cli_sync: Mutex::new(None),
        })
    }

    pub fn last_cli_sync_report(&self) -> Option<Value> {
        self.last_cli_sync.lock().clone()
    }

    pub(super) fn attach_hub(&self, hub: &Arc<Hub>) {
        *self.hub.lock() = Some(Arc::downgrade(hub));
    }

    pub(super) fn attached_hub(&self) -> Option<Arc<Hub>> {
        self.hub.lock().as_ref().and_then(std::sync::Weak::upgrade)
    }

    pub(super) fn record_endpoint_server_name(
        &self,
        endpoint: &str,
        account_label: Option<&str>,
        server_name: &str,
    ) {
        let Ok((canonical, _)) = canonicalize_endpoint(endpoint) else {
            return;
        };
        let Ok(acct) = normalize_account_label(account_label) else {
            return;
        };
        let Ok(valid_srv) = validate_server_identifier(server_name) else {
            return;
        };
        if crate::headless_mcp::is_reserved_broker_sync_name(&valid_srv) {
            return;
        }
        self.endpoint_server_names
            .lock()
            .entry((canonical, acct))
            .or_default()
            .insert(valid_srv);
    }

    /// `[P2-2]` & `[P2-5]`: Reconciles CLI proxy config files for all active shareable credentials
    /// under `cli_sync_tx_lock` and returns a structured `cliSync` report without swallowing store
    /// or per-CLI errors.
    pub(super) fn reconcile_attached_hub_cli_configs(&self) -> Value {
        let Some(hub) = self.attached_hub() else {
            return json!({
                "action": "sync",
                "status": "skipped",
                "credentialsSynced": 0,
                "servers": [],
                "updated": [],
                "skippedForeign": [],
                "errors": [],
            });
        };
        let endpoints = self.proxy_endpoints_if_started();
        let _tx_guard = self.cli_sync_tx_lock.lock();
        let records = match self.store.list() {
            Ok(records) => records,
            Err(err) => {
                let rep = cli_sync_error_report("sync", &err);
                *self.last_cli_sync.lock() = Some(rep.clone());
                return rep;
            }
        };
        let mut all_servers = Vec::new();
        let mut all_updated = Vec::new();
        let mut all_skipped = Vec::new();
        let mut all_errors = Vec::new();
        let mut count = 0usize;
        for (_, rec) in records {
            if !rec.secret.auth_mode().is_shareable() {
                continue;
            }
            match sync_hub_cli_configs_for_endpoint_locked(
                &hub,
                &rec.canonical_endpoint,
                &rec.account_label,
                None,
                crate::headless_mcp::ProxySyncTransport::Stdio,
                endpoints.as_ref(),
                false,
            ) {
                Ok(single) => {
                    if single["action"] == "sync" {
                        count += 1;
                    }
                    for s in single["servers"].as_array().into_iter().flatten() {
                        all_servers.push(s.clone());
                    }
                    for p in single["updated"].as_array().into_iter().flatten() {
                        if !all_updated.contains(p) {
                            all_updated.push(p.clone());
                        }
                    }
                    for p in single["skippedForeign"].as_array().into_iter().flatten() {
                        if !all_skipped.contains(p) {
                            all_skipped.push(p.clone());
                        }
                    }
                    for e in single["errors"].as_array().into_iter().flatten() {
                        all_errors.push(e.clone());
                    }
                }
                Err(err) => {
                    let redacted = redact_cli_sync_error(&err);
                    tracing::warn!(
                        endpoint = %rec.canonical_endpoint,
                        reason = %redacted,
                        "MCP broker CLI config reconciliation failed"
                    );
                    all_errors.push(json!(redacted));
                }
            }
        }
        let report = json!({
            "action": "sync",
            "status": if all_errors.is_empty() { "ok" } else { "error" },
            "credentialsSynced": count,
            "servers": all_servers,
            "updated": all_updated,
            "skippedForeign": all_skipped,
            "errors": all_errors,
        });
        *self.last_cli_sync.lock() = Some(report.clone());
        report
    }

    pub fn state_revision(&self) -> u64 {
        self.state_rev.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub fn oauth_completed_notify(&self) -> &tokio::sync::Notify {
        &self.oauth_notify
    }

    fn bump_state_revision(&self) {
        self.state_rev.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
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

    /// Validates `raw_target` against `origin_endpoint` SSRF policy, resolves DNS once,
    /// verifies all resolved IPs against loopback/link-local/metadata/unauthorized-private
    /// rules, and returns a DNS-pinned `reqwest::Client` so connection establishment cannot
    /// be redirected by DNS rebinding (`[P1-2]`).
    async fn pinned_oauth_client(
        &self,
        origin_endpoint: &Url,
        raw_target: &str,
        allowed_oauth_hosts: &[String],
        label: &str,
    ) -> Result<(Client, Url)> {
        let (target, trusted_for_private_ip) =
            validate_oauth_target_url(origin_endpoint, raw_target, allowed_oauth_hosts, label)?;
        let origin_is_loopback = is_loopback_host(origin_endpoint.host_str());
        let port = target
            .port_or_known_default()
            .ok_or_else(|| anyhow!("{label} URL has unknown port"))?;

        let mut builder = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(OAUTH_HTTP_TIMEOUT);

        if parse_url_ip_literal(&target).is_none() {
            let domain = target
                .host_str()
                .ok_or_else(|| anyhow!("{label} missing domain"))?;
            let resolved = self.dns.resolve(domain, port).await?;
            let mut validated = Vec::with_capacity(resolved.len());
            for addr in resolved {
                let ip = addr.ip();
                if origin_is_loopback {
                    ensure!(
                        canonical_ipv4_or_v6(ip).is_loopback(),
                        "{label} resolved to non-loopback IP `{ip}` for loopback MCP endpoint"
                    );
                } else {
                    ensure!(
                        !is_hard_blocked_ssrf_ip(ip),
                        "{label} host `{domain}` resolved to forbidden loopback/link-local/metadata IP `{ip}`"
                    );
                    if is_private_intranet_ip(ip) {
                        ensure!(
                            trusted_for_private_ip,
                            "{label} host `{domain}` resolved to unauthorized private IP `{ip}`"
                        );
                    }
                }
                validated.push(SocketAddr::new(ip, port));
            }
            builder = builder.resolve_to_addrs(domain, &validated);
        }

        let client = builder.build().context("failed to build OAuth HTTP client")?;
        Ok((client, target))
    }

    // -----------------------------------------------------------------------
    // Credential Storage & Lifecycle
    // -----------------------------------------------------------------------

    pub fn set_credential(
        &self,
        endpoint: &str,
        account_label: Option<&str>,
        secret: CredentialSecret,
    ) -> Result<(String, String, StorageBackendKind)> {
        self.set_credential_inner(endpoint, account_label, secret, true)
    }

    fn set_credential_inner(
        &self,
        endpoint: &str,
        account_label: Option<&str>,
        secret: CredentialSecret,
        sync_attached_hub: bool,
    ) -> Result<(String, String, StorageBackendKind)> {
        let (can, acct, backend, _) =
            self.set_credential_with_cli_sync(endpoint, account_label, secret, sync_attached_hub, None)?;
        Ok((can, acct, backend))
    }

    fn set_credential_with_cli_sync(
        &self,
        endpoint: &str,
        account_label: Option<&str>,
        mut secret: CredentialSecret,
        sync_attached_hub: bool,
        explicit_server_name: Option<&str>,
    ) -> Result<(String, String, StorageBackendKind, Option<Value>)> {
        let (canonical_endpoint, upstream_url) = canonicalize_endpoint(endpoint)?;
        let account_label = normalize_account_label(account_label)?;
        let origin_url = Url::parse(&upstream_url)?;

        match &mut secret {
            CredentialSecret::Oauth(oauth) => {
                ensure!(
                    !oauth.access_token.trim().is_empty() && !oauth.client_id.trim().is_empty(),
                    "OAuth access_token and client_id cannot be empty"
                );
                HeaderValue::from_str(&format!("Bearer {}", oauth.access_token.trim()))
                    .map_err(|_| anyhow!("OAuth access_token contains invalid HTTP header bytes"))?;
                let mut norm_hosts = Vec::with_capacity(oauth.allowed_oauth_hosts.len());
                for h in &oauth.allowed_oauth_hosts {
                    norm_hosts.push(normalize_allowed_oauth_host(h)?);
                }
                oauth.allowed_oauth_hosts = norm_hosts;
                let (validated_token_ep, _) = validate_oauth_target_url(
                    &origin_url,
                    &oauth.token_endpoint,
                    &oauth.allowed_oauth_hosts,
                    "token_endpoint",
                )?;
                oauth.token_endpoint = validated_token_ep.to_string();
                if let Some(ref auth_ep) = oauth.authorization_endpoint {
                    let (u, _) = validate_oauth_target_url(
                        &origin_url,
                        auth_ep,
                        &oauth.allowed_oauth_hosts,
                        "authorization_endpoint",
                    )?;
                    oauth.authorization_endpoint = Some(u.to_string());
                }
                if let Some(ref reg_ep) = oauth.registration_endpoint {
                    let (u, _) = validate_oauth_target_url(
                        &origin_url,
                        reg_ep,
                        &oauth.allowed_oauth_hosts,
                        "registration_endpoint",
                    )?;
                    oauth.registration_endpoint = Some(u.to_string());
                }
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
            CredentialSecret::NativeOnly { .. } => {}
        }

        let record = StoredRecord {
            canonical_endpoint: canonical_endpoint.clone(),
            upstream_url,
            account_label: account_label.clone(),
            updated_at: now_ms(),
            secret,
        };
        let is_shareable = record.secret.auth_mode().is_shareable();
        let started_endpoints = if sync_attached_hub && is_shareable {
            self.proxy_endpoints_if_started()
        } else {
            None
        };

        // `[P2-5]`: Execute credential persistence, grant cascade revocation (`NativeOnly`), and
        // synchronous CLI config sync/removal inside a single `cli_sync_tx_lock` transaction so an
        // in-flight async sync can never write stale proxy entries back after a `NativeOnly` switch!
        let _tx_guard = self.cli_sync_tx_lock.lock();
        let attached_hub = self.attached_hub();
        let pre_names = if !is_shareable {
            self.pending_oauth.lock().retain(|p| {
                !(p.canonical_endpoint == canonical_endpoint && p.account_label == account_label)
            });
            self.cascade_revoke_for_credential(&canonical_endpoint, &account_label);
            attached_hub
                .as_deref()
                .map(|h| {
                    collect_known_server_names_for_endpoint(
                        h,
                        &canonical_endpoint,
                        &account_label,
                        explicit_server_name,
                    )
                })
                .unwrap_or_default()
        } else {
            BTreeSet::new()
        };

        let (_, backend) = self
            .store
            .put_unconditional(&canonical_endpoint, &account_label, &record)?;
        self.bump_state_revision();
        if !is_shareable {
            self.purge_cli_sync_grants_for(&canonical_endpoint, &account_label);
        }

        let cli_sync = if !is_shareable {
            if let Some(ref hub) = attached_hub {
                let report = match remove_hub_cli_configs_with_names_locked(
                    hub,
                    &canonical_endpoint,
                    &account_label,
                    &pre_names,
                ) {
                    Ok(rep) => rep,
                    Err(err) => cli_sync_error_report("remove", &err),
                };
                self.endpoint_server_names
                    .lock()
                    .remove(&(canonical_endpoint.clone(), account_label.clone()));
                *self.last_cli_sync.lock() = Some(report.clone());
                Some(report)
            } else {
                None
            }
        } else if sync_attached_hub {
            if let Some(ref hub) = attached_hub {
                let report = match sync_hub_cli_configs_for_endpoint_locked(
                    hub,
                    &canonical_endpoint,
                    &account_label,
                    explicit_server_name,
                    crate::headless_mcp::ProxySyncTransport::Stdio,
                    started_endpoints.as_ref(),
                    false,
                ) {
                    Ok(rep) => rep,
                    Err(err) => cli_sync_error_report("sync", &err),
                };
                *self.last_cli_sync.lock() = Some(report.clone());
                Some(report)
            } else {
                None
            }
        } else {
            None
        };
        Ok((canonical_endpoint, account_label, backend, cli_sync))
    }

    /// Revokes all dependent grants FIRST, purges any in-flight OAuth flows for this slot,
    /// and then deletes & verifies removal across OS Keychain and `EncryptedVault` (`[P2-5]`).
    /// Always increments `state_revision` even when OS Keychain deletion returns `Err` so
    /// `StatusCache` immediately invalidates stale `connected` entries.
    pub fn revoke_credential(
        &self,
        endpoint: &str,
        account_label: Option<&str>,
    ) -> Result<(String, String, bool, Vec<String>)> {
        let (can, acct, removed, revoked, _) =
            self.revoke_credential_with_cli_sync(endpoint, account_label, None)?;
        Ok((can, acct, removed, revoked))
    }

    fn revoke_credential_with_cli_sync(
        &self,
        endpoint: &str,
        account_label: Option<&str>,
        explicit_server_name: Option<&str>,
    ) -> Result<(String, String, bool, Vec<String>, Option<Value>)> {
        let (canonical_endpoint, _) = canonicalize_endpoint(endpoint)?;
        let account_label = normalize_account_label(account_label)?;

        // `[P2-5]`: Hold `cli_sync_tx_lock` across grant revocation, credential tombstone write,
        // and CLI config file removal so no concurrent async/sync CLI sync can interleave and
        // write stale proxy entries back after removal.
        let _tx_guard = self.cli_sync_tx_lock.lock();
        let pre_hub = self.attached_hub();
        let pre_names = pre_hub
            .as_deref()
            .map(|h| {
                collect_known_server_names_for_endpoint(
                    h,
                    &canonical_endpoint,
                    &account_label,
                    explicit_server_name,
                )
            })
            .unwrap_or_default();

        // 1. Immediately revoke all root & descendant grants + pending OAuth flows first.
        let revoked_grants =
            self.cascade_revoke_for_credential(&canonical_endpoint, &account_label);
        self.purge_cli_sync_grants_for(&canonical_endpoint, &account_label);
        self.pending_oauth.lock().retain(|p| {
            !(p.canonical_endpoint == canonical_endpoint && p.account_label == account_label)
        });

        // 2. Atomically record revocation tombstone, delete secrets, and verify unreadability.
        // `[P2-5]`: Unconditionally bump `state_revision` before propagating `revoke_res?` so
        // partial failures (e.g. OS Keychain locked/error after Vault tombstone write and grant
        // cascade revocation) immediately invalidate `extension_auth::StatusCache`.
        let revoke_res = self
            .store
            .revoke_and_verify(&canonical_endpoint, &account_label);
        self.bump_state_revision();

        let cli_sync = if let Some(ref hub) = pre_hub {
            let report = remove_hub_cli_configs_with_names_locked(
                hub,
                &canonical_endpoint,
                &account_label,
                &pre_names,
            )?;
            self.endpoint_server_names
                .lock()
                .remove(&(canonical_endpoint.clone(), account_label.clone()));
            Some(report)
        } else {
            None
        };

        let removed = revoke_res?;

        Ok((
            canonical_endpoint,
            account_label,
            removed,
            revoked_grants,
            cli_sync,
        ))
    }

    fn purge_cli_sync_grants_for(&self, canonical_endpoint: &str, account_label: &str) {
        self.cli_sync_grants.lock().retain(|(ep, acct, _), _| {
            !(ep == canonical_endpoint && acct == account_label)
        });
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
            .filter(|(_, rec)| {
                filter_canonical
                    .as_deref()
                    .is_none_or(|f| rec.canonical_endpoint == f)
            })
            .map(|(gen, rec)| {
                let count = grants_snapshot
                    .iter()
                    .filter(|g| {
                        g.endpoints.iter().any(|b| {
                            b.canonical_endpoint == rec.canonical_endpoint
                                && b.account_label == rec.account_label
                        })
                    })
                    .count();
                rec.to_public_summary(gen, count, now)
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

        if let Some((gen, rec)) = self
            .store
            .get_with_generation(&canonical_endpoint, &account_label)?
        {
            let mut summary = rec.to_public_summary(gen, grants.len(), now);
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
        self.discover_oauth_metadata_with_allowlist(endpoint_url, &[])
            .await
    }

    pub async fn discover_oauth_metadata_with_allowlist(
        &self,
        endpoint_url: &Url,
        allowed_oauth_hosts: &[String],
    ) -> Result<DiscoveredOAuthMetadata> {
        // Validate the MCP origin itself against SSRF IP rules before probing well-known paths.
        let (origin_client, _) = self
            .pinned_oauth_client(
                endpoint_url,
                endpoint_url.as_str(),
                allowed_oauth_hosts,
                "MCP endpoint",
            )
            .await?;

        let mut prm: Option<ProtectedResourceMetadata> = None;
        for candidate in build_prm_candidates(endpoint_url) {
            if let Ok(resp) = origin_client
                .get(candidate)
                .header(header::ACCEPT, "application/json")
                .send()
                .await
            {
                if resp.status().is_success() {
                    let parsed = read_bounded_json::<ProtectedResourceMetadata>(
                        resp,
                        MAX_OAUTH_RESPONSE_BYTES,
                        "oauth-protected-resource",
                    )
                    .await?;
                    if !parsed.authorization_servers.is_empty() {
                        prm = Some(parsed);
                        break;
                    }
                }
            }
        }

        if prm.is_none() {
            if let Ok(resp) = origin_client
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
                        if let Some(meta_url) = parse_www_authenticate_resource_metadata(
                            www,
                            endpoint_url,
                            allowed_oauth_hosts,
                        ) {
                            let (meta_client, pinned_meta_url) = self
                                .pinned_oauth_client(
                                    endpoint_url,
                                    meta_url.as_str(),
                                    allowed_oauth_hosts,
                                    "resource_metadata",
                                )
                                .await?;
                            if let Ok(meta_resp) = meta_client
                                .get(pinned_meta_url)
                                .header(header::ACCEPT, "application/json")
                                .send()
                                .await
                            {
                                if meta_resp.status().is_success() {
                                    prm = Some(
                                        read_bounded_json::<ProtectedResourceMetadata>(
                                            meta_resp,
                                            MAX_OAUTH_RESPONSE_BYTES,
                                            "resource_metadata",
                                        )
                                        .await?,
                                    );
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
                let (_, as_url) = self
                    .pinned_oauth_client(
                        endpoint_url,
                        as_raw,
                        allowed_oauth_hosts,
                        "authorization_server",
                    )
                    .await?;
                let resource = meta
                    .resource
                    .unwrap_or_else(|| endpoint_url.to_string());
                (resource, as_url, meta.scopes_supported)
            }
            _ => {
                let origin_only = Url::parse(&endpoint_url.origin().unicode_serialization())?;
                (endpoint_url.to_string(), origin_only, Vec::new())
            }
        };

        let (as_client, _) = self
            .pinned_oauth_client(
                endpoint_url,
                auth_server_url.as_str(),
                allowed_oauth_hosts,
                "authorization_server",
            )
            .await?;

        let mut as_meta: Option<AuthServerMetadata> = None;
        for candidate in build_as_metadata_candidates(&auth_server_url) {
            if let Ok(resp) = as_client
                .get(candidate)
                .header(header::ACCEPT, "application/json")
                .send()
                .await
            {
                if resp.status().is_success() {
                    let parsed = read_bounded_json::<AuthServerMetadata>(
                        resp,
                        MAX_OAUTH_RESPONSE_BYTES,
                        "oauth-authorization-server",
                    )
                    .await?;
                    if parsed.authorization_endpoint.is_some() && parsed.token_endpoint.is_some() {
                        as_meta = Some(parsed);
                        break;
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

        // Validate authorization_endpoint, token_endpoint, and registration_endpoint against SSRF & DNS rules.
        let (auth_ep_url, _) = validate_oauth_target_url(
            endpoint_url,
            as_meta
                .authorization_endpoint
                .as_deref()
                .context("missing authorization_endpoint")?,
            allowed_oauth_hosts,
            "authorization_endpoint",
        )?;
        let (_, token_ep_url) = self
            .pinned_oauth_client(
                endpoint_url,
                as_meta
                    .token_endpoint
                    .as_deref()
                    .context("missing token_endpoint")?,
                allowed_oauth_hosts,
                "token_endpoint",
            )
            .await?;
        let registration_endpoint = match as_meta.registration_endpoint.as_deref() {
            Some(reg) if !reg.trim().is_empty() => {
                let (_, reg_url) = self
                    .pinned_oauth_client(
                        endpoint_url,
                        reg,
                        allowed_oauth_hosts,
                        "registration_endpoint",
                    )
                    .await?;
                Some(reg_url.to_string())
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
            authorization_endpoint: auth_ep_url.to_string(),
            token_endpoint: token_ep_url.to_string(),
            registration_endpoint,
            scopes_supported,
        })
    }

    async fn dynamic_client_register(
        &self,
        origin_endpoint: &Url,
        allowed_oauth_hosts: &[String],
        registration_endpoint: &str,
        redirect_uri: &str,
    ) -> Result<(String, Option<String>)> {
        let (client, pinned_url) = self
            .pinned_oauth_client(
                origin_endpoint,
                registration_endpoint,
                allowed_oauth_hosts,
                "registration_endpoint",
            )
            .await?;
        let resp = client
            .post(pinned_url)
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
        let parsed: DcrResponse =
            read_bounded_json(resp, MAX_OAUTH_RESPONSE_BYTES, "DCR").await?;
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
        self.start_oauth_with_allowlist(
            endpoint,
            account_label,
            redirect_uri,
            explicit_client_id,
            requested_scope,
            state_ttl_secs,
            &[],
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn start_oauth_with_allowlist(
        &self,
        endpoint: &str,
        account_label: Option<&str>,
        redirect_uri: &str,
        explicit_client_id: Option<&str>,
        requested_scope: Option<&str>,
        state_ttl_secs: Option<u64>,
        allowed_oauth_hosts: &[String],
    ) -> Result<OAuthStartResult> {
        let (canonical_endpoint, upstream_url) = canonicalize_endpoint(endpoint)?;
        let account_label = normalize_account_label(account_label)?;
        let redirect_parsed = validate_endpoint_or_redirect_url(redirect_uri, "redirect_uri")?;
        let redirect_uri = redirect_parsed.to_string();

        let mut norm_allowed_hosts = Vec::with_capacity(allowed_oauth_hosts.len());
        for pattern in allowed_oauth_hosts {
            norm_allowed_hosts.push(normalize_allowed_oauth_host(pattern)?);
        }

        if let Some(existing) = self.store.get(&canonical_endpoint, &account_label)? {
            if matches!(existing.secret, CredentialSecret::NativeOnly { .. }) {
                bail!("endpoint `{canonical_endpoint}` is marked authMode=native-only and cannot use shared broker OAuth");
            }
        }
        let started_generation = self
            .store
            .current_generation(&canonical_endpoint, &account_label)?;

        let endpoint_parsed = Url::parse(&upstream_url)?;
        let metadata = self
            .discover_oauth_metadata_with_allowlist(&endpoint_parsed, &norm_allowed_hosts)
            .await?;

        let (client_id, client_secret) =
            if let Some(cid) = explicit_client_id.map(str::trim).filter(|s| !s.is_empty()) {
                (cid.to_owned(), None)
            } else if let Some(reg_ep) = metadata.registration_endpoint.as_deref() {
                self.dynamic_client_register(
                    &endpoint_parsed,
                    &norm_allowed_hosts,
                    reg_ep,
                    &redirect_uri,
                )
                .await?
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
                started_generation,
                allowed_oauth_hosts: norm_allowed_hosts,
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

        let origin_parsed = Url::parse(&flow.upstream_url)?;
        let (token_client, pinned_token_url) = self
            .pinned_oauth_client(
                &origin_parsed,
                &flow.metadata.token_endpoint,
                &flow.allowed_oauth_hosts,
                "token_endpoint",
            )
            .await?;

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

        let resp = token_client
            .post(pinned_token_url)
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

        let token_resp: OAuthTokenResponse =
            read_bounded_json(resp, MAX_OAUTH_RESPONSE_BYTES, "OAuth token endpoint").await?;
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
                allowed_oauth_hosts: flow.allowed_oauth_hosts,
            }),
        };

        // CAS write-back (`[P2-5]`): reject if a concurrent `revoke` or `set_credential` advanced
        // the slot generation while the token exchange HTTP call was awaiting.
        let (_, backend) = self.store.put_if_generation_matches(
            &flow.canonical_endpoint,
            &flow.account_label,
            flow.started_generation,
            false,
            &record,
        )?;
        self.bump_state_revision();

        let cli_sync = if let Some(hub) = self.attached_hub() {
            let report = match sync_hub_cli_configs_for_endpoint(
                &hub,
                &flow.canonical_endpoint,
                &flow.account_label,
                None,
                crate::headless_mcp::ProxySyncTransport::Stdio,
                false,
            )
            .await
            {
                Ok(rep) => rep,
                Err(err) => cli_sync_error_report("sync", &err),
            };
            *self.last_cli_sync.lock() = Some(report.clone());
            Some(report)
        } else {
            None
        };

        self.oauth_notify.notify_waiters();

        Ok(OAuthCompletionSummary {
            canonical_endpoint: flow.canonical_endpoint,
            account_label: flow.account_label,
            expires_at,
            has_refresh_token,
            storage_backend: backend.as_str(),
            cli_sync,
        })
    }

    fn refresh_mutex(&self, canonical_endpoint: &str, account_label: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.refresh_locks
            .lock()
            .entry((canonical_endpoint.to_owned(), account_label.to_owned()))
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    /// Resolves and, when needed, singleflight-refreshes upstream auth headers for `binding`.
    /// When `force_if_generation` is `Some(seen_gen)` (after an upstream `401`), refreshes only
    /// if the stored credential generation is still `<= seen_gen` (`[P2-6]`), coalescing
    /// concurrent `401` retries into a single refresh HTTP call.
    pub async fn resolve_upstream_auth(
        &self,
        binding: &EndpointBinding,
        force_if_generation: Option<u64>,
    ) -> Result<UpstreamAuthInjection> {
        let (mut generation, mut record) = self
            .store
            .get_with_generation(&binding.canonical_endpoint, &binding.account_label)?
            .ok_or_else(|| anyhow!("MCP credential not found or revoked"))?;

        if let CredentialSecret::Oauth(ref oauth) = record.secret {
            let expired_or_skew = oauth
                .expires_at
                .is_some_and(|exp| now_ms().saturating_add(REFRESH_SKEW_MS) >= exp);
            let force_needed = force_if_generation.is_some_and(|seen| generation <= seen);
            if expired_or_skew || force_needed {
                (generation, record) = self
                    .refresh_oauth_singleflight(
                        &binding.canonical_endpoint,
                        &binding.account_label,
                        force_if_generation,
                    )
                    .await?;
            }
        }

        build_upstream_injection(generation, record)
    }

    async fn refresh_oauth_singleflight(
        &self,
        canonical_endpoint: &str,
        account_label: &str,
        force_if_generation: Option<u64>,
    ) -> Result<(u64, StoredRecord)> {
        let lock = self.refresh_mutex(canonical_endpoint, account_label);
        let _guard = lock.lock().await;

        let (observed_gen, mut record) = self
            .store
            .get_with_generation(canonical_endpoint, account_label)?
            .ok_or_else(|| anyhow!("MCP credential revoked during refresh"))?;

        let CredentialSecret::Oauth(ref oauth) = record.secret else {
            return Ok((observed_gen, record));
        };

        let expired_or_skew = oauth
            .expires_at
            .is_some_and(|exp| now_ms().saturating_add(REFRESH_SKEW_MS) >= exp);
        let force_needed = force_if_generation.is_some_and(|seen| observed_gen <= seen);
        if !expired_or_skew && !force_needed {
            return Ok((observed_gen, record));
        }

        let refresh_token = oauth
            .refresh_token
            .as_deref()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| anyhow!("OAuth access token expired and no refresh_token is available"))?;

        let origin_parsed = Url::parse(&record.upstream_url)?;
        let (token_client, pinned_token_url) = self
            .pinned_oauth_client(
                &origin_parsed,
                &oauth.token_endpoint,
                &oauth.allowed_oauth_hosts,
                "token_endpoint",
            )
            .await?;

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

        let resp = token_client
            .post(pinned_token_url)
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

        let refreshed: OAuthTokenResponse =
            read_bounded_json(resp, MAX_OAUTH_RESPONSE_BYTES, "OAuth token refresh").await?;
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

        // CAS write-back (`[P2-5]`): if `revoke_credential` or a newer `set_credential` ran while
        // the refresh HTTP request was in flight, refuse to resurrect the revoked credential.
        let (new_gen, _) = self.store.put_if_generation_matches(
            canonical_endpoint,
            account_label,
            observed_gen,
            true,
            &record,
        )?;
        self.bump_state_revision();
        Ok((new_gen, record))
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

        let mut validated_allowed_servers = Vec::with_capacity(scope.allowed_servers.len());
        for s in &scope.allowed_servers {
            let valid = validate_server_identifier(s)?;
            if !validated_allowed_servers.contains(&valid) {
                validated_allowed_servers.push(valid);
            }
        }
        scope.allowed_servers = validated_allowed_servers;

        let (
            parent_grant_id,
            default_binding,
            default_server_key,
            server_bindings,
            namespaced_allowlist,
            inherit_to_children,
            expires_at,
        ) = match source {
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
                let default_srv_key = match server_name {
                    Some(raw) if !raw.is_empty() => {
                        let valid = validate_server_identifier(&raw)?;
                        bindings.insert(valid.clone(), default_binding.clone());
                        valid
                    }
                    _ => String::new(),
                };
                for (srv, (ep, acct)) in extra_servers {
                    let srv_name = validate_server_identifier(&srv)?;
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

                let ns_allowlist = if scope.read_only {
                    let built = build_namespaced_allowlist(
                        &scope.read_only_allowlist,
                        &default_srv_key,
                        &bindings,
                        &scope.allowed_servers,
                    )?;
                    scope.read_only_allowlist = format_canonical_allowlist(&built);
                    built
                } else {
                    ensure!(
                        scope.read_only_allowlist.is_empty(),
                        "read_only_allowlist requires read_only=true"
                    );
                    BTreeMap::new()
                };

                let exp = now.saturating_add(ttl_secs * 1000);
                (
                    None,
                    default_binding,
                    default_srv_key,
                    bindings,
                    ns_allowlist,
                    inherit_to_children,
                    exp,
                )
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

                if parent.scope.read_only && !scope.read_only {
                    bail!("child grant cannot escalate a read_only parent grant");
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
                let default_srv_key = parent.default_server_key.clone();
                let server_bindings = parent.server_bindings.clone();
                let parent_expires = parent.expires_at;
                let parent_read_only = parent.scope.read_only;
                let parent_ns_allowlist = parent.namespaced_allowlist.clone();
                drop(grants);

                let ns_allowlist = if scope.read_only {
                    let child_ns = build_namespaced_allowlist(
                        &scope.read_only_allowlist,
                        &default_srv_key,
                        &server_bindings,
                        &scope.allowed_servers,
                    )?;
                    // `[P1-1]`: When parent is `read_only`, child's allowlist MUST ALWAYS be a subset
                    // of parent's allowlist — even when parent's allowlist is empty (`[]`), in which
                    // case any non-empty child allowlist is rejected!
                    if parent_read_only && !is_namespaced_allowlist_subset(&child_ns, &parent_ns_allowlist) {
                        bail!(
                            "child grant read_only_allowlist must be a subset of parent read_only_allowlist"
                        );
                    }
                    scope.read_only_allowlist = format_canonical_allowlist(&child_ns);
                    child_ns
                } else {
                    ensure!(
                        scope.read_only_allowlist.is_empty(),
                        "read_only_allowlist requires read_only=true"
                    );
                    BTreeMap::new()
                };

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
                    default_srv_key,
                    server_bindings,
                    ns_allowlist,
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
            default_server_key,
            server_bindings,
            scope: scope.clone(),
            namespaced_allowlist,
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

    pub fn revoke_grant(&self, grant_id: &str) -> Vec<String> {
        let mut grants = self.grants.lock();
        cascade_revoke_ids(&mut grants, vec![grant_id.to_owned()])
    }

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
            default_server_key: matched.default_server_key,
            server_bindings: matched.server_bindings,
            scope: matched.scope,
            namespaced_allowlist: matched.namespaced_allowlist,
            inherit_to_children: matched.inherit_to_children,
            expires_at: matched.expires_at,
        })
    }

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
        let mut grants = self.grants.lock();
        let Some(entry) = grants.get_mut(grant_id) else {
            return;
        };
        let server_key = match server_name.filter(|s| !s.is_empty()) {
            Some(s) => s.to_owned(),
            None => entry.default_server_key.clone(),
        };
        let map = entry.tool_annotations.entry(server_key).or_default();
        for tool in tools {
            let Some(name) = tool.get("name").and_then(Value::as_str) else {
                continue;
            };
            if validate_exact_tool_name(name).is_err() {
                continue;
            }
            let is_safe = tool_is_annotated_read_only(tool);
            map.insert(name.to_owned(), is_safe);
        }
    }

    pub fn enforce_jsonrpc_policy(
        &self,
        grant: &AuthenticatedGrant,
        server_name: Option<&str>,
        payload: &Value,
    ) -> std::result::Result<(), ReadOnlyViolation> {
        if !grant.scope.read_only {
            return Ok(());
        }
        let (_, canonical_server_key) =
            grant
                .resolve_target(server_name)
                .map_err(|e| ReadOnlyViolation {
                    message: e.to_string(),
                })?;

        match payload {
            Value::Object(_) => {
                self.check_single_jsonrpc_read_only(grant, &canonical_server_key, payload)
            }
            Value::Array(items) => {
                if items.is_empty() {
                    return Err(ReadOnlyViolation {
                        message: "empty JSON-RPC batch rejected under read_only grant".into(),
                    });
                }
                for item in items {
                    self.check_single_jsonrpc_read_only(grant, &canonical_server_key, item)?;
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
        canonical_server_key: &str,
        item: &Value,
    ) -> std::result::Result<(), ReadOnlyViolation> {
        let Some(method) = item.get("method").and_then(Value::as_str) else {
            if item.get("jsonrpc") == Some(&json!("2.0"))
                && (item.get("result").is_some() || item.get("error").is_some())
            {
                return Ok(());
            }
            return Err(ReadOnlyViolation {
                message: "JSON-RPC message missing method under read_only grant".into(),
            });
        };

        // `[P2-3]`: `logging/setLevel` is intentionally excluded under `read_only` grants.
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
            | "completion/complete" => Ok(()),
            "tools/call" => {
                // `[P2-4]`: Require exact non-empty `name == name.trim()` match (no whitespace trimming bypass).
                let Some(raw_name) = item
                    .get("params")
                    .and_then(|p| p.get("name"))
                    .and_then(Value::as_str)
                else {
                    return Err(ReadOnlyViolation {
                        message: "tools/call missing valid tool name under read_only grant".into(),
                    });
                };
                if validate_exact_tool_name(raw_name).is_err() {
                    return Err(ReadOnlyViolation {
                        message: "tools/call tool name contains illegal leading/trailing whitespace or control characters".into(),
                    });
                }

                let annotated = self
                    .grants
                    .lock()
                    .get(&grant.grant_id)
                    .and_then(|g| g.tool_annotations.get(canonical_server_key))
                    .and_then(|m| m.get(raw_name))
                    .copied();

                let in_allowlist = grant
                    .namespaced_allowlist
                    .get(canonical_server_key)
                    .is_some_and(|set| set.contains(raw_name));

                match annotated {
                    Some(false) => Err(ReadOnlyViolation {
                        message: format!(
                            "read_only grant blocked non-read-only tool `{raw_name}`"
                        ),
                    }),
                    Some(true) => Ok(()),
                    None if in_allowlist => Ok(()),
                    None => Err(ReadOnlyViolation {
                        message: format!(
                            "read_only grant fail-closed on unannotated tool `{raw_name}`"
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
            "readOnlyAllowlist": g.scope.read_only_allowlist,
            "inheritToChildren": g.inherit_to_children,
            "allowedServers": g.scope.allowed_servers,
            "ownerBot": g.scope.owner_bot,
            "child": g.scope.child,
            "createdAt": g.created_at,
            "expiresAt": g.expires_at,
        })
    }
}

/// `[P2-4]`: Strictly requires standard MCP `annotations.readOnlyHint == true` and
/// `annotations.destructiveHint != true`. Non-standard top-level `readOnlyHint`/`readOnly`
/// fields are ignored fail-closed.
fn tool_is_annotated_read_only(tool: &Value) -> bool {
    let Some(annotations) = tool.get("annotations").and_then(Value::as_object) else {
        return false;
    };
    let read_only_hint = annotations.get("readOnlyHint").and_then(Value::as_bool);
    let destructive_hint = annotations
        .get("destructiveHint")
        .and_then(Value::as_bool)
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

fn build_upstream_injection(generation: u64, record: StoredRecord) -> Result<UpstreamAuthInjection> {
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
        generation,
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

fn string_list_field(body: &Value, keys: &[&str]) -> Result<Vec<String>> {
    for k in keys {
        if let Some(val) = body.get(*k) {
            let arr = val
                .as_array()
                .with_context(|| format!("field `{k}` must be an array of strings"))?;
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let s = item
                    .as_str()
                    .with_context(|| format!("field `{k}` must contain only strings"))?;
                out.push(s.to_owned());
            }
            return Ok(out);
        }
    }
    Ok(Vec::new())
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
        if let Ok(parsed) = validate_endpoint_or_redirect_url(&candidate, "callback") {
            return Ok(parsed.to_string());
        }
    }
    bail!("redirectUri is required when local loopback listen address is unknown")
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ExtraServerSpec {
    endpoint: String,
    #[serde(default, alias = "accountLabel")]
    account_label: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ExtraServerTarget {
    EndpointUrl(String),
    Detailed(ExtraServerSpec),
}

/// `[P3-10]`: Strict `mint-grant` request parser with `deny_unknown_fields` (no silent fallback
/// to `read_only=false` on malformed field types or misspelled security properties).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MintGrantAdminInput {
    action: String,
    #[serde(default)]
    endpoint: Option<String>,
    #[serde(default, alias = "accountLabel")]
    account_label: Option<String>,
    #[serde(default, alias = "serverName")]
    server_name: Option<String>,
    #[serde(default, alias = "parentGrantId")]
    parent_grant_id: Option<String>,
    #[serde(default = "default_true", alias = "inheritToChildren")]
    inherit_to_children: bool,
    #[serde(default)]
    servers: BTreeMap<String, ExtraServerTarget>,
    #[serde(default)]
    scope: Option<GrantScope>,
    // Optional flat scope fields when `scope` object is omitted:
    #[serde(default, alias = "allowedServers")]
    allowed_servers: Option<Vec<String>>,
    #[serde(default, alias = "readOnly")]
    read_only: Option<bool>,
    #[serde(default, alias = "readOnlyAllowlist")]
    read_only_allowlist: Option<Vec<String>>,
    #[serde(default, alias = "ttlSecs")]
    ttl_secs: Option<u64>,
    #[serde(default, alias = "ownerBot")]
    owner_bot: Option<String>,
    #[serde(default)]
    child: Option<bool>,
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
            let allowed_oauth_hosts =
                string_list_field(&body, &["allowedOauthHosts", "allowed_oauth_hosts"])?;
            if let Some(raw_srv) = str_field(&body, &["serverName", "server_name"]) {
                let valid_srv = validate_server_identifier(raw_srv)?;
                ensure!(
                    !crate::headless_mcp::is_reserved_broker_sync_name(&valid_srv),
                    "refusing reserved Kode MCP server name `{valid_srv}`"
                );
                broker.record_endpoint_server_name(endpoint, account_label, &valid_srv);
            }
            let started = broker
                .start_oauth_with_allowlist(
                    endpoint,
                    account_label,
                    &redirect_uri,
                    client_id,
                    scope,
                    ttl_secs,
                    &allowed_oauth_hosts,
                )
                .await?;
            Ok(serde_json::to_value(started)?)
        }

        "set-secret" => {
            let endpoint =
                str_field(&body, &["endpoint"]).context("endpoint is required for set-secret")?;
            let account_label = str_field(&body, &["accountLabel", "account_label"]);
            let explicit_server_name = match str_field(&body, &["serverName", "server_name"]) {
                Some(raw) => {
                    let valid = validate_server_identifier(raw)?;
                    ensure!(
                        !crate::headless_mcp::is_reserved_broker_sync_name(&valid),
                        "refusing reserved Kode MCP server name `{valid}`"
                    );
                    Some(valid)
                }
                None => None,
            };
            let transport = parse_cli_sync_transport(str_field(&body, &["transport"]))?;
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
                    let allowed_oauth_hosts =
                        string_list_field(&body, &["allowedOauthHosts", "allowed_oauth_hosts"])?;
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
                        allowed_oauth_hosts,
                    })
                }
                AuthMode::NativeOnly => CredentialSecret::NativeOnly {
                    note: str_field(&body, &["note", "reason"]).map(str::to_owned),
                },
            };

            if let Some(ref srv) = explicit_server_name {
                broker.record_endpoint_server_name(endpoint, account_label, srv);
            }
            let (canonical, acct, backend, tx_cli_sync) = broker.set_credential_with_cli_sync(
                endpoint,
                account_label,
                secret,
                false,
                explicit_server_name.as_deref(),
            )?;
            let cli_sync = if mode.is_shareable() {
                sync_hub_cli_configs_for_endpoint(
                    hub,
                    &canonical,
                    &acct,
                    explicit_server_name.as_deref(),
                    transport,
                    false,
                )
                .await?
            } else {
                match tx_cli_sync {
                    Some(rep) => rep,
                    None => remove_hub_cli_configs_for_endpoint(
                        hub,
                        &canonical,
                        &acct,
                        explicit_server_name.as_deref(),
                    )?,
                }
            };
            Ok(json!({
                "saved": true,
                "canonicalEndpoint": canonical,
                "accountLabel": acct,
                "authMode": mode.as_str(),
                "shareable": mode.is_shareable(),
                "storageBackend": backend.as_str(),
                "cliSync": cli_sync,
            }))
        }

        "revoke" => {
            let endpoint =
                str_field(&body, &["endpoint"]).context("endpoint is required for revoke")?;
            let account_label = str_field(&body, &["accountLabel", "account_label"]);
            let explicit_server_name = match str_field(&body, &["serverName", "server_name"]) {
                Some(raw) => {
                    let valid = validate_server_identifier(raw)?;
                    ensure!(
                        !crate::headless_mcp::is_reserved_broker_sync_name(&valid),
                        "refusing reserved Kode MCP server name `{valid}`"
                    );
                    Some(valid)
                }
                None => None,
            };
            let (canonical, acct, removed, revoked_grants, cli_sync_opt) = broker
                .revoke_credential_with_cli_sync(
                    endpoint,
                    account_label,
                    explicit_server_name.as_deref(),
                )?;
            let cli_sync = match cli_sync_opt {
                Some(report) => report,
                None => remove_hub_cli_configs_for_endpoint(
                    hub,
                    &canonical,
                    &acct,
                    explicit_server_name.as_deref(),
                )?,
            };
            Ok(json!({
                "revoked": true,
                "credentialRemoved": removed,
                "canonicalEndpoint": canonical,
                "accountLabel": acct,
                "revokedGrantIds": revoked_grants,
                "cliSync": cli_sync,
            }))
        }

        "sync-cli-configs" => {
            let transport = parse_cli_sync_transport(str_field(&body, &["transport"]))?;
            let include_process_env =
                bool_field(&body, &["includeProcessEnv", "include_process_env"]).unwrap_or(false);
            let explicit_server_name = match str_field(&body, &["serverName", "server_name"]) {
                Some(raw) => {
                    let valid = validate_server_identifier(raw)?;
                    ensure!(
                        !crate::headless_mcp::is_reserved_broker_sync_name(&valid),
                        "refusing reserved Kode MCP server name `{valid}`"
                    );
                    Some(valid)
                }
                None => None,
            };
            if let Some(endpoint) = str_field(&body, &["endpoint"]) {
                let account_label = str_field(&body, &["accountLabel", "account_label"]);
                let (canonical, _) = canonicalize_endpoint(endpoint)?;
                let acct = normalize_account_label(account_label)?;
                if let Some(ref srv) = explicit_server_name {
                    broker.record_endpoint_server_name(endpoint, account_label, srv);
                }
                let status = broker.credential_status(&canonical, Some(&acct))?;
                if status["found"] == true && status["shareable"] != false {
                    let cli_sync = sync_hub_cli_configs_for_endpoint(
                        hub,
                        &canonical,
                        &acct,
                        explicit_server_name.as_deref(),
                        transport,
                        include_process_env,
                    )
                    .await?;
                    Ok(json!({
                        "synced": true,
                        "canonicalEndpoint": canonical,
                        "accountLabel": acct,
                        "cliSync": cli_sync,
                    }))
                } else {
                    let cli_sync = remove_hub_cli_configs_for_endpoint(
                        hub,
                        &canonical,
                        &acct,
                        explicit_server_name.as_deref(),
                    )?;
                    Ok(json!({
                        "synced": true,
                        "canonicalEndpoint": canonical,
                        "accountLabel": acct,
                        "cliSync": cli_sync,
                    }))
                }
            } else {
                let cli_sync =
                    sync_all_hub_cli_configs(hub, transport, include_process_env).await?;
                Ok(json!({
                    "synced": true,
                    "cliSync": cli_sync,
                }))
            }
        }

        "mint-grant" => {
            let parsed: MintGrantAdminInput =
                serde_json::from_value(body).context("invalid mint-grant request payload")?;
            let _ = &parsed.action;

            let has_flat_scope_fields = parsed.allowed_servers.is_some()
                || parsed.read_only.is_some()
                || parsed.read_only_allowlist.is_some()
                || parsed.ttl_secs.is_some()
                || parsed.owner_bot.is_some()
                || parsed.child.is_some();
            if parsed.scope.is_some() && has_flat_scope_fields {
                bail!("specify grant scope fields either inside `scope` or at top level, not both");
            }

            let scope = match parsed.scope {
                Some(s) => s,
                None => GrantScope {
                    allowed_servers: parsed.allowed_servers.unwrap_or_default(),
                    read_only: parsed.read_only.unwrap_or(false),
                    read_only_allowlist: parsed.read_only_allowlist.unwrap_or_default(),
                    ttl_secs: parsed.ttl_secs.unwrap_or(DEFAULT_GRANT_TTL_SECS),
                    owner_bot: parsed.owner_bot,
                    child: parsed.child.unwrap_or(false),
                },
            };

            // `[P3-11]`: Validate `serverName` and `servers` map keys strictly before minting/proxy definition.
            let server_name = match parsed.server_name {
                Some(raw) if !raw.is_empty() => Some(validate_server_identifier(&raw)?),
                _ => None,
            };

            let source = if let Some(parent_id) =
                parsed.parent_grant_id.as_deref().map(str::trim).filter(|s| !s.is_empty())
            {
                ensure!(
                    parsed.endpoint.is_none() && parsed.servers.is_empty(),
                    "parentGrantId cannot be combined with endpoint or servers"
                );
                GrantSource::ParentGrant {
                    parent_grant_id: parent_id.to_owned(),
                    inherit_to_children: parsed.inherit_to_children,
                }
            } else {
                let endpoint = parsed
                    .endpoint
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .context("either endpoint or parentGrantId is required for mint-grant")?
                    .to_owned();
                let mut extra_servers = BTreeMap::new();
                for (srv, target) in parsed.servers {
                    let valid_srv = validate_server_identifier(&srv)?;
                    match target {
                        ExtraServerTarget::EndpointUrl(ep) => {
                            extra_servers.insert(valid_srv, (ep, None));
                        }
                        ExtraServerTarget::Detailed(spec) => {
                            extra_servers.insert(valid_srv, (spec.endpoint, spec.account_label));
                        }
                    }
                }
                GrantSource::Endpoint {
                    endpoint,
                    account_label: parsed.account_label,
                    server_name: server_name.clone(),
                    inherit_to_children: parsed.inherit_to_children,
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
            if bool_field(&body, &["inheritToChildren", "inherit_to_children"])
                .is_some_and(|v| !v)
            {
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
            if summary
                .cli_sync
                .as_ref()
                .is_some_and(|rep| rep["status"] == "error")
            {
                tracing::warn!(
                    endpoint = %summary.canonical_endpoint,
                    errors = ?summary.cli_sync.as_ref().map(|r| &r["errors"]),
                    "MCP OAuth 2.1 succeeded, but CLI proxy config sync reported errors"
                );
            }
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
// Production Zero-Secret CLI Config Sync Orchestration (`[P1-1]` & `[P2-4]`)
// ---------------------------------------------------------------------------

pub(super) fn redact_cli_sync_error(err: &anyhow::Error) -> String {
    let raw = format!("{err:#}");
    let mut out = String::with_capacity(raw.len());
    for token in raw.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        let lower = token.to_ascii_lowercase();
        if lower.contains("kmg_") {
            out.push_str("[REDACTED_GRANT_TOKEN]");
        } else {
            out.push_str(token);
        }
    }
    out
}

pub(super) fn cli_sync_error_report(action: &str, err: &anyhow::Error) -> Value {
    let redacted = redact_cli_sync_error(err);
    tracing::warn!(action, reason = %redacted, "MCP broker CLI config sync failed");
    json!({
        "action": action,
        "status": "error",
        "servers": [],
        "updated": [],
        "skippedForeign": [],
        "removed": [],
        "errors": [redacted],
    })
}

pub(super) fn normalize_account_label_for_hub(raw: Option<&str>) -> Result<String> {
    normalize_account_label(raw)
}

fn parse_cli_sync_transport(raw: Option<&str>) -> Result<crate::headless_mcp::ProxySyncTransport> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None | Some("stdio" | "Stdio") => Ok(crate::headless_mcp::ProxySyncTransport::Stdio),
        Some("http" | "loopback-http" | "loopbackHttp" | "LoopbackHttp") => {
            Ok(crate::headless_mcp::ProxySyncTransport::LoopbackHttp)
        }
        Some(other) => bail!("unsupported CLI sync transport `{other}`; expected `stdio` or `loopback-http`"),
    }
}

pub fn derive_default_server_name(canonical_endpoint: &str) -> String {
    let mut slug = String::from("broker_");
    let stripped = canonical_endpoint
        .strip_prefix("https://")
        .or_else(|| canonical_endpoint.strip_prefix("http://"))
        .unwrap_or(canonical_endpoint);
    let mut prev_underscore = true;
    for ch in stripped.chars() {
        if slug.len() >= 60 {
            break;
        }
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_underscore = false;
        } else if !prev_underscore {
            slug.push('_');
            prev_underscore = true;
        }
    }
    let trimmed = slug.trim_end_matches('_');
    if trimmed.len() <= "broker".len() {
        "broker_mcp".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn resolve_codex_home_for_hub(hub: &Hub) -> Option<PathBuf> {
    let doc = hub.store.document("agents").ok()?;
    for profile in doc["value"]["profiles"].as_array().into_iter().flatten() {
        let is_codex = profile["type"] == "codex"
            || (profile["type"] == "custom" && profile["protocol"] == "codex");
        if !is_codex {
            continue;
        }
        let stem = profile["executable"]
            .as_str()
            .and_then(|e| Path::new(e).file_stem())
            .and_then(|s| s.to_str());
        if stem == Some("tcodex") {
            continue;
        }
        if let Some(raw) = profile["env"]["CODEX_HOME"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let path = PathBuf::from(raw);
            if path.is_absolute() {
                return Some(path);
            }
        }
    }
    None
}

fn collect_known_server_names_for_endpoint(
    hub: &Hub,
    canonical_endpoint: &str,
    account_label: &str,
    explicit_server_name: Option<&str>,
) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    let mut try_insert = |candidate: &str| {
        if let Ok(valid) = validate_server_identifier(candidate) {
            if !crate::headless_mcp::is_reserved_broker_sync_name(&valid) {
                names.insert(valid);
            }
        }
    };

    if let Some(explicit) = explicit_server_name {
        try_insert(explicit);
    }

    if let Some(recorded) = hub
        .mcp_broker
        .endpoint_server_names
        .lock()
        .get(&(canonical_endpoint.to_owned(), account_label.to_owned()))
        .cloned()
    {
        for name in recorded {
            try_insert(&name);
        }
    }

    if let Ok(agent_hub_doc) = hub.store.document("agent-hub") {
        for source in agent_hub_doc["value"]["sources"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let (Some(src_id), Some(release)) =
                (source["id"].as_str(), source["release"].as_str())
            else {
                continue;
            };
            let release_dir = hub
                .extensions
                .root
                .join("sources")
                .join(src_id)
                .join("releases")
                .join(release)
                .join("package");
            let Ok(release_root) = std::fs::canonicalize(release_dir) else {
                continue;
            };
            for pkg in source["packages"].as_array().into_iter().flatten() {
                if pkg["enabled"] == false {
                    continue;
                }
                let pkg_key = pkg["path"].as_str().unwrap_or_default();
                let Some(pkg_dir) =
                    super::extension_auth::package_dir_in_release(&release_root, pkg_key)
                else {
                    continue;
                };
                for srv in pkg["mcp"].as_array().into_iter().flatten() {
                    if srv["type"] == "stdio" {
                        continue;
                    }
                    let Some(srv_name) = srv["name"].as_str() else {
                        continue;
                    };
                    let Some(info) = super::extension_files::package_mcp_endpoint_info(
                        &pkg_dir, "", srv_name,
                    ) else {
                        continue;
                    };
                    if info.native_only {
                        continue;
                    }
                    if canonicalize_endpoint(&info.url)
                        .is_ok_and(|(ep_can, _)| ep_can == canonical_endpoint)
                    {
                        try_insert(srv_name);
                    }
                }
            }
        }
    }

    if let Ok(connectors_doc) = hub.store.document("bot-connectors") {
        for conn in connectors_doc["value"]["connectors"]
            .as_array()
            .into_iter()
            .flatten()
        {
            if conn["type"] != "mcp" || conn["enabled"] == false {
                continue;
            }
            let Some(raw_url) = conn["config"]["url"].as_str() else {
                continue;
            };
            if !canonicalize_endpoint(raw_url).is_ok_and(|(ep_can, _)| ep_can == canonical_endpoint)
            {
                continue;
            }
            if let Some(name) = conn["config"]["app_id"]
                .as_str()
                .or_else(|| conn["config"]["server_name"].as_str())
                .or_else(|| conn["config"]["name"].as_str())
                .or_else(|| conn["name"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                try_insert(name);
            }
        }
    }

    if !names.is_empty() {
        let mut recorded = hub.mcp_broker.endpoint_server_names.lock();
        let slot = recorded
            .entry((canonical_endpoint.to_owned(), account_label.to_owned()))
            .or_default();
        for n in &names {
            slot.insert(n.clone());
        }
    }

    names
}

/// `[P2-5]`: Atomically reads `cli_sync_grants`, validates grant liveness, and mints/stores
/// at most one CLI sync grant per `(canonical_endpoint, account_label, server_name)`.
fn get_or_mint_cli_sync_grant(
    broker: &McpAuthBroker,
    canonical_endpoint: &str,
    account_label: &str,
    server_name: &str,
) -> Result<(String, String)> {
    let _mint_guard = broker.cli_sync_mint_lock.lock();
    let key = (
        canonical_endpoint.to_owned(),
        account_label.to_owned(),
        server_name.to_owned(),
    );
    let now = now_ms();
    if let Some((gid, gtok)) = broker.cli_sync_grants.lock().get(&key).cloned() {
        let still_valid = broker.grants.lock().get(&gid).is_some_and(|entry| {
            !entry.revoked && entry.expires_at > now.saturating_add(60_000)
        });
        if still_valid {
            return Ok((gid, gtok));
        }
    }
    let minted = broker.mint_grant(
        GrantSource::Endpoint {
            endpoint: canonical_endpoint.to_owned(),
            account_label: Some(account_label.to_owned()),
            server_name: Some(server_name.to_owned()),
            inherit_to_children: false,
            extra_servers: BTreeMap::new(),
        },
        GrantScope {
            allowed_servers: vec![server_name.to_owned()],
            read_only: false,
            read_only_allowlist: Vec::new(),
            ttl_secs: MAX_GRANT_TTL_SECS,
            owner_bot: None,
            child: false,
        },
    )?;
    let pair = (minted.grant_id, minted.grant_token);
    broker
        .cli_sync_grants
        .lock()
        .insert(key, pair.clone());
    Ok(pair)
}

fn sync_hub_cli_configs_for_endpoint_sync(
    hub: &Hub,
    canonical_endpoint: &str,
    account_label: &str,
    explicit_server_name: Option<&str>,
    transport: crate::headless_mcp::ProxySyncTransport,
    endpoints: Option<&super::mcp_proxy::McpProxyEndpoints>,
    include_process_env: bool,
) -> Result<Value> {
    let _tx_guard = hub.mcp_broker.cli_sync_tx_lock.lock();
    sync_hub_cli_configs_for_endpoint_locked(
        hub,
        canonical_endpoint,
        account_label,
        explicit_server_name,
        transport,
        endpoints,
        include_process_env,
    )
}

fn sync_hub_cli_configs_for_endpoint_locked(
    hub: &Hub,
    canonical_endpoint: &str,
    account_label: &str,
    explicit_server_name: Option<&str>,
    transport: crate::headless_mcp::ProxySyncTransport,
    endpoints: Option<&super::mcp_proxy::McpProxyEndpoints>,
    include_process_env: bool,
) -> Result<Value> {
    // `[P2-5]`: Under `cli_sync_tx_lock`, re-verify right before minting/writing that the
    // credential still exists, has not been concurrently revoked, and remains in a shareable
    // Broker-managed mode (not `AuthMode::NativeOnly`). If concurrently revoked or switched to
    // `NativeOnly`, run removal instead of writing stale proxy entries back onto disk!
    let is_live_shareable = matches!(
        hub.mcp_broker.store.get(canonical_endpoint, account_label)?,
        Some(ref rec) if rec.secret.auth_mode().is_shareable()
    );
    if !is_live_shareable {
        hub.mcp_broker
            .cascade_revoke_for_credential(canonical_endpoint, account_label);
        hub.mcp_broker
            .purge_cli_sync_grants_for(canonical_endpoint, account_label);
        let pre = collect_known_server_names_for_endpoint(
            hub,
            canonical_endpoint,
            account_label,
            explicit_server_name,
        );
        let mut removed = remove_hub_cli_configs_with_names_locked(
            hub,
            canonical_endpoint,
            account_label,
            &pre,
        )?;
        hub.mcp_broker
            .endpoint_server_names
            .lock()
            .remove(&(canonical_endpoint.to_owned(), account_label.to_owned()));
        if include_process_env {
            removed["processEnv"] = json!({});
        }
        return Ok(removed);
    }

    let codex_home = resolve_codex_home_for_hub(hub);
    let derived_fallback = derive_default_server_name(canonical_endpoint);
    let mut names = collect_known_server_names_for_endpoint(
        hub,
        canonical_endpoint,
        account_label,
        explicit_server_name,
    );
    let mut all_errors = Vec::new();
    let used_derived = names.is_empty();
    if used_derived {
        names.insert(derived_fallback.clone());
    } else if !names.contains(&derived_fallback) {
        let prev_derived = hub.mcp_broker.cli_sync_grants.lock().remove(&(
            canonical_endpoint.to_owned(),
            account_label.to_owned(),
            derived_fallback.clone(),
        ));
        if let Some((old_gid, _)) = prev_derived {
            hub.mcp_broker.revoke_grant(&old_gid);
            match crate::headless_mcp::remove_broker_proxy_configs(
                &hub.extensions.home,
                codex_home.as_deref(),
                &derived_fallback,
            ) {
                Ok(cleanup) => {
                    for e in &cleanup.errors {
                        all_errors.push(format!("[{derived_fallback}] {e}"));
                    }
                }
                Err(err) => {
                    let redacted = redact_cli_sync_error(&err);
                    tracing::warn!(
                        server = %derived_fallback,
                        reason = %redacted,
                        "Failed to clean derived fallback CLI proxy entry"
                    );
                    all_errors.push(format!("[{derived_fallback}] {redacted}"));
                }
            }
        }
    }

    let mut server_reports = Vec::new();
    let mut all_updated = Vec::new();
    let mut all_skipped = Vec::new();
    let mut process_env = serde_json::Map::new();

    if include_process_env {
        if let Some(ep) = endpoints {
            process_env.insert(
                super::mcp_proxy::ENV_BROKER_URL.to_owned(),
                json!(ep.base_http_url),
            );
            if let Some(ref sock) = ep.socket_path {
                process_env.insert(
                    super::mcp_proxy::ENV_BROKER_SOCKET.to_owned(),
                    json!(sock.to_string_lossy()),
                );
            }
        }
    }

    for srv_name in names {
        let (grant_id, grant_token) = get_or_mint_cli_sync_grant(
            &hub.mcp_broker,
            canonical_endpoint,
            account_label,
            &srv_name,
        )?;
        let report = crate::headless_mcp::sync_broker_proxy_configs(
            &hub.extensions.home,
            codex_home.as_deref(),
            &srv_name,
            &grant_id,
            Some(&srv_name),
            None,
            endpoints,
            transport,
        )?;
        for p in &report.updated {
            if !all_updated.contains(p) {
                all_updated.push(p.clone());
            }
        }
        for p in &report.skipped_foreign {
            if !all_skipped.contains(p) {
                all_skipped.push(p.clone());
            }
        }
        for e in &report.errors {
            all_errors.push(format!("[{srv_name}] {e}"));
        }
        if include_process_env {
            process_env.insert(report.grant_token_env.clone(), json!(grant_token.clone()));
            process_env.insert(report.grant_id_token_env.clone(), json!(grant_token));
        }
        server_reports.push(serde_json::to_value(&report)?);
    }

    if !all_errors.is_empty() {
        tracing::warn!(
            endpoint = %canonical_endpoint,
            errors = ?all_errors,
            "MCP broker CLI config sync reported target errors"
        );
    }

    let mut out = json!({
        "action": "sync",
        "status": if all_errors.is_empty() { "ok" } else { "error" },
        "transport": match transport {
            crate::headless_mcp::ProxySyncTransport::Stdio => "stdio",
            crate::headless_mcp::ProxySyncTransport::LoopbackHttp => "loopback-http",
        },
        "usedDerivedServerName": used_derived,
        "brokerHttpUrl": endpoints.map(|e| e.base_http_url.clone()),
        "brokerSocketPath": endpoints.and_then(|e| e.socket_path.clone()),
        "servers": server_reports,
        "updated": all_updated,
        "skippedForeign": all_skipped,
        "errors": all_errors,
        "externalEnvNote": "Zero-secret proxy config written to disk. Kode-managed sessions automatically inject isolated KODE_MCP_GRANT_TOKEN_<SERVER>_<HASH8> / KODE_MCP_GRANT_TOKEN_<GRANT_ID> and KODE_MCP_BROKER_SOCKET / KODE_MCP_BROKER_URL; standalone external CLIs must supply those env vars at launch.",
    });
    if include_process_env {
        out["processEnv"] = Value::Object(process_env);
    }
    *hub.mcp_broker.last_cli_sync.lock() = Some(out.clone());
    Ok(out)
}

pub(super) async fn sync_hub_cli_configs_for_endpoint(
    hub: &Arc<Hub>,
    canonical_endpoint: &str,
    account_label: &str,
    explicit_server_name: Option<&str>,
    transport: crate::headless_mcp::ProxySyncTransport,
    include_process_env: bool,
) -> Result<Value> {
    let _async_sync_guard = hub.mcp_broker.cli_sync_async_lock.lock().await;
    let endpoints = if matches!(
        transport,
        crate::headless_mcp::ProxySyncTransport::LoopbackHttp
    ) || include_process_env
    {
        Some(hub.mcp_broker.ensure_proxy().await?)
    } else {
        match hub.mcp_broker.ensure_proxy().await {
            Ok(ep) => Some(ep),
            Err(_) => hub.mcp_broker.proxy_endpoints_if_started(),
        }
    };
    let hub_clone = hub.clone();
    let can = canonical_endpoint.to_owned();
    let acct = account_label.to_owned();
    let explicit = explicit_server_name.map(str::to_owned);
    tokio::task::spawn_blocking(move || {
        sync_hub_cli_configs_for_endpoint_sync(
            &hub_clone,
            &can,
            &acct,
            explicit.as_deref(),
            transport,
            endpoints.as_ref(),
            include_process_env,
        )
    })
    .await?
}

fn remove_hub_cli_configs_with_names_locked(
    hub: &Hub,
    canonical_endpoint: &str,
    account_label: &str,
    extra_names: &BTreeSet<String>,
) -> Result<Value> {
    let codex_home = resolve_codex_home_for_hub(hub);
    let mut names =
        collect_known_server_names_for_endpoint(hub, canonical_endpoint, account_label, None);
    names.extend(extra_names.iter().cloned());
    names.insert(derive_default_server_name(canonical_endpoint));

    let mut server_reports = Vec::new();
    let mut all_removed = Vec::new();
    let mut all_missing = Vec::new();
    let mut all_unchanged = Vec::new();
    let mut all_errors = Vec::new();

    for srv_name in names {
        let report = crate::headless_mcp::remove_broker_proxy_configs(
            &hub.extensions.home,
            codex_home.as_deref(),
            &srv_name,
        )?;
        for p in &report.removed {
            if !all_removed.contains(p) {
                all_removed.push(p.clone());
            }
        }
        for p in &report.missing {
            if !all_missing.contains(p) {
                all_missing.push(p.clone());
            }
        }
        for p in &report.unchanged {
            if !all_unchanged.contains(p) {
                all_unchanged.push(p.clone());
            }
        }
        for e in &report.errors {
            all_errors.push(format!("[{srv_name}] {e}"));
        }
        server_reports.push(serde_json::to_value(&report)?);
    }

    if !all_errors.is_empty() {
        tracing::warn!(
            endpoint = %canonical_endpoint,
            errors = ?all_errors,
            "MCP broker CLI config removal reported target errors"
        );
    }

    let out = json!({
        "action": "remove",
        "status": if all_errors.is_empty() { "ok" } else { "error" },
        "servers": server_reports,
        "removed": all_removed,
        "missing": all_missing,
        "unchanged": all_unchanged,
        "errors": all_errors,
    });
    *hub.mcp_broker.last_cli_sync.lock() = Some(out.clone());
    Ok(out)
}

pub(super) fn remove_hub_cli_configs_for_endpoint(
    hub: &Hub,
    canonical_endpoint: &str,
    account_label: &str,
    explicit_server_name: Option<&str>,
) -> Result<Value> {
    let _tx_guard = hub.mcp_broker.cli_sync_tx_lock.lock();
    let pre = collect_known_server_names_for_endpoint(
        hub,
        canonical_endpoint,
        account_label,
        explicit_server_name,
    );
    let out =
        remove_hub_cli_configs_with_names_locked(hub, canonical_endpoint, account_label, &pre)?;
    hub.mcp_broker
        .endpoint_server_names
        .lock()
        .remove(&(canonical_endpoint.to_owned(), account_label.to_owned()));
    Ok(out)
}

pub(super) async fn sync_all_hub_cli_configs(
    hub: &Arc<Hub>,
    transport: crate::headless_mcp::ProxySyncTransport,
    include_process_env: bool,
) -> Result<Value> {
    let _async_sync_guard = hub.mcp_broker.cli_sync_async_lock.lock().await;
    let records = hub.mcp_broker.store.list()?;
    let shareable = records
        .into_iter()
        .filter(|(_, rec)| rec.secret.auth_mode().is_shareable())
        .collect::<Vec<_>>();
    if shareable.is_empty() {
        let mut empty = json!({
            "action": "sync",
            "status": "ok",
            "credentialsSynced": 0,
            "servers": [],
            "updated": [],
            "skippedForeign": [],
            "errors": [],
        });
        if include_process_env {
            empty["processEnv"] = json!({});
        }
        *hub.mcp_broker.last_cli_sync.lock() = Some(empty.clone());
        return Ok(empty);
    }
    let endpoints = Some(hub.mcp_broker.ensure_proxy().await?);
    let hub_clone = hub.clone();
    tokio::task::spawn_blocking(move || {
        let mut all_servers = Vec::new();
        let mut all_updated = Vec::new();
        let mut all_skipped = Vec::new();
        let mut all_errors = Vec::new();
        let mut merged_env = serde_json::Map::new();
        let mut count = 0usize;
        for (_, rec) in shareable {
            let single = sync_hub_cli_configs_for_endpoint_sync(
                &hub_clone,
                &rec.canonical_endpoint,
                &rec.account_label,
                None,
                transport,
                endpoints.as_ref(),
                include_process_env,
            )?;
            if single["action"] == "sync" {
                count += 1;
            }
            for s in single["servers"].as_array().into_iter().flatten() {
                all_servers.push(s.clone());
            }
            for p in single["updated"].as_array().into_iter().flatten() {
                if !all_updated.contains(p) {
                    all_updated.push(p.clone());
                }
            }
            for p in single["skippedForeign"].as_array().into_iter().flatten() {
                if !all_skipped.contains(p) {
                    all_skipped.push(p.clone());
                }
            }
            for e in single["errors"].as_array().into_iter().flatten() {
                all_errors.push(e.clone());
            }
            if let Some(env_obj) = single.get("processEnv").and_then(Value::as_object) {
                for (k, v) in env_obj {
                    merged_env.insert(k.clone(), v.clone());
                }
            }
        }
        let mut out = json!({
            "action": "sync",
            "status": if all_errors.is_empty() { "ok" } else { "error" },
            "credentialsSynced": count,
            "brokerHttpUrl": endpoints.as_ref().map(|e| e.base_http_url.clone()),
            "brokerSocketPath": endpoints.as_ref().and_then(|e| e.socket_path.clone()),
            "servers": all_servers,
            "updated": all_updated,
            "skippedForeign": all_skipped,
            "errors": all_errors,
        });
        if include_process_env {
            out["processEnv"] = Value::Object(merged_env);
        }
        *hub_clone.mcp_broker.last_cli_sync.lock() = Some(out.clone());
        Ok(out)
    })
    .await?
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
        fail_delete: AtomicBool,
        items: Mutex<HashMap<String, Vec<u8>>>,
    }

    impl MockKeychain {
        fn new(available: bool) -> Arc<Self> {
            Arc::new(Self {
                available: AtomicBool::new(available),
                fail_delete: AtomicBool::new(false),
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
            ensure!(
                !self.fail_delete.load(Ordering::SeqCst),
                "simulated keychain delete failure"
            );
            self.items.lock().remove(account);
            Ok(())
        }
    }

    struct MapDnsResolver {
        hosts: HashMap<String, Vec<IpAddr>>,
    }

    impl DnsResolver for MapDnsResolver {
        fn resolve<'a>(
            &'a self,
            host: &'a str,
            port: u16,
        ) -> Pin<Box<dyn Future<Output = Result<Vec<SocketAddr>>> + Send + 'a>> {
            let key = host.to_ascii_lowercase();
            let found = self.hosts.get(&key).cloned();
            Box::pin(async move {
                let ips = found.ok_or_else(|| anyhow!("unmapped test host `{key}`"))?;
                Ok(ips.into_iter().map(|ip| SocketAddr::new(ip, port)).collect())
            })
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
                    token_endpoint: "https://iam.it.woa.com/oauth2/token".into(),
                    authorization_endpoint: None,
                    registration_endpoint: None,
                    issuer: None,
                    resource: Some("https://mcpgw.knot.woa.com/tapd/".into()),
                    scope: Some("tapd:read tapd:write".into()),
                    allowed_oauth_hosts: Vec::new(),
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

        let reopened = McpAuthBroker::with_vault_only(vault_dir.clone());
        let st = reopened
            .credential_status("https://mcpgw.knot.woa.com/tapd", Some("work"))
            .unwrap();
        assert_eq!(st["found"], true);
        assert_eq!(st["status"], "authorized");

        let enc_path = vault_dir.join("vault.v1.enc");
        let mut tampered = fs::read(&enc_path).unwrap();
        let last = tampered.len() - 1;
        tampered[last] ^= 0x01;
        fs::write(&enc_path, &tampered).unwrap();
        assert!(reopened.list_summaries(None).is_err());
    }

    #[tokio::test]
    async fn keychain_priority_vault_fallback_and_recovery_anti_rollback_p2_7() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("mcp-vault");
        let keychain = MockKeychain::new(true);
        let broker = McpAuthBroker::with_backends(vault_dir.clone(), Some(keychain.clone()));

        // 1) Initial write lands in OS Keychain (generation 1 = `kc_v1_stale_token`).
        let (_, _, backend) = broker
            .set_credential(
                "https://mcp.example.org/v1",
                Some("prod"),
                CredentialSecret::Bearer {
                    token: "kc_v1_stale_token".into(),
                },
            )
            .unwrap();
        assert_eq!(backend, StorageBackendKind::OsKeychain);

        // 2) Keychain goes offline -> update lands in EncryptedVault (generation 2 = `vault_v2_fresh_token`).
        keychain.available.store(false, Ordering::SeqCst);
        let (_, _, fallback_backend) = broker
            .set_credential(
                "https://mcp.example.org/v1",
                Some("prod"),
                CredentialSecret::Bearer {
                    token: "vault_v2_fresh_token".into(),
                },
            )
            .unwrap();
        assert_eq!(fallback_backend, StorageBackendKind::EncryptedVault);

        // 3) Keychain recovers! Reading MUST return generation 2 (`vault_v2_fresh_token`), NOT stale `kc_v1_stale_token`!
        keychain.available.store(true, Ordering::SeqCst);
        let inj = broker
            .resolve_upstream_auth(
                &EndpointBinding {
                    canonical_endpoint: "https://mcp.example.org/v1".into(),
                    account_label: "prod".into(),
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(inj.headers[0].1.to_str().unwrap(), "Bearer vault_v2_fresh_token");
        assert_eq!(inj.generation, 2);

        // `[P3-1]`: Seed a stale Active generation-1 slot directly in Vault while Keychain holds
        // generation-2, then read: Keychain wins AND synchronously purges the stale Vault slot!
        let stale_slot_id = slot_key("https://mcp.example.org/v1", "prod");
        broker
            .store
            .vault
            .put_slot(
                &stale_slot_id,
                &VersionedSlot {
                    generation: 1,
                    updated_at: 1,
                    state: SlotState::Active(StoredRecord {
                        canonical_endpoint: "https://mcp.example.org/v1".into(),
                        upstream_url: "https://mcp.example.org/v1".into(),
                        account_label: "prod".into(),
                        updated_at: 1,
                        secret: CredentialSecret::Bearer {
                            token: "stale_vault_copy_must_be_purged".into(),
                        },
                    }),
                },
            )
            .unwrap();
        assert!(broker
            .store
            .vault
            .get_slot(&stale_slot_id)
            .unwrap()
            .is_some());

        // `[P3-1]` Verify cleanup failures propagate (never swallowed with `let _ =`):
        // On macOS, temporarily mark `vault.v1.enc` user-immutable (`UF_IMMUTABLE = 0x2`) so
        // `get_slot` succeeds while `remove_slot`'s atomic `rename` fails with `EPERM`.
        #[cfg(target_os = "macos")]
        {
            use std::ffi::CString;
            use std::os::unix::ffi::OsStrExt;
            const UF_IMMUTABLE: libc::c_uint = 0x0000_0002;
            let enc_cstr =
                CString::new(broker.store.vault.vault_file().as_os_str().as_bytes()).unwrap();
            struct ResetFlags(CString);
            impl Drop for ResetFlags {
                fn drop(&mut self) {
                    // SAFETY: `self.0` is a valid NUL-terminated path owned by `ResetFlags`.
                    unsafe {
                        let _ = libc::chflags(self.0.as_ptr(), 0);
                    }
                }
            }
            let _reset = ResetFlags(enc_cstr.clone());
            // SAFETY: `enc_cstr` is a valid NUL-terminated filesystem path.
            let rc = unsafe { libc::chflags(enc_cstr.as_ptr(), UF_IMMUTABLE) };
            assert_eq!(rc, 0, "chflags(UF_IMMUTABLE) must succeed on test file");

            let cleanup_err = broker
                .resolve_upstream_auth(
                    &EndpointBinding {
                        canonical_endpoint: "https://mcp.example.org/v1".into(),
                        account_label: "prod".into(),
                    },
                    None,
                )
                .await
                .expect_err("P3-1: stale Vault cleanup error must propagate instead of being swallowed");
            assert!(
                cleanup_err.to_string().contains("purge stale fallback slot"),
                "unexpected error: {cleanup_err:#}"
            );
        }

        let inj_clean = broker
            .resolve_upstream_auth(
                &EndpointBinding {
                    canonical_endpoint: "https://mcp.example.org/v1".into(),
                    account_label: "prod".into(),
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(
            inj_clean.headers[0].1.to_str().unwrap(),
            "Bearer vault_v2_fresh_token"
        );
        assert!(
            broker
                .store
                .vault
                .get_slot(&stale_slot_id)
                .unwrap()
                .is_none(),
            "P3-1: stale Active Vault slot must be synchronously deleted when Keychain wins"
        );

        // `[P3-A]`: Seed a lower-generation `Revoked` tombstone in Vault while Keychain holds
        // generation 2 (`k >= v`): both `list_summaries` (`list()`) and `resolve_upstream_auth`
        // (`resolve_newest_slot_locked()`) must unconditionally purge the lower-gen Vault tombstone!
        for check_via_list in [true, false] {
            broker
                .store
                .vault
                .put_slot(
                    &stale_slot_id,
                    &VersionedSlot {
                        generation: 1,
                        updated_at: 1,
                        state: SlotState::Revoked {
                            canonical_endpoint: "https://mcp.example.org/v1".into(),
                            account_label: "prod".into(),
                        },
                    },
                )
                .unwrap();
            assert!(broker.store.vault.get_slot(&stale_slot_id).unwrap().is_some());
            if check_via_list {
                let summaries = broker.list_summaries(None).unwrap();
                assert_eq!(summaries["credentials"].as_array().unwrap().len(), 1);
            } else {
                let _ = broker
                    .resolve_upstream_auth(
                        &EndpointBinding {
                            canonical_endpoint: "https://mcp.example.org/v1".into(),
                            account_label: "prod".into(),
                        },
                        None,
                    )
                    .await
                    .unwrap();
            }
            assert!(
                broker.store.vault.get_slot(&stale_slot_id).unwrap().is_none(),
                "P3-A: lower-generation Revoked tombstone in Vault must be purged when Keychain wins (via_list={check_via_list})"
            );
        }

        // 4) Keychain degrades again, user revokes credential -> tombstone generation 3 in Vault.
        //    When Keychain recovers again, revoked token MUST NOT resurrect!
        keychain.available.store(false, Ordering::SeqCst);
        // Revoke while keychain is locked: revoke_credential propagates keychain error, yet
        // STILL writes the higher-generation tombstone in Vault so even after Keychain unlocks,
        // the old Keychain secret is masked and cannot resurrect!
        assert!(broker
            .revoke_credential("https://mcp.example.org/v1", Some("prod"))
            .is_err());
        keychain.available.store(true, Ordering::SeqCst);
        assert!(broker
            .resolve_upstream_auth(
                &EndpointBinding {
                    canonical_endpoint: "https://mcp.example.org/v1".into(),
                    account_label: "prod".into(),
                },
                None,
            )
            .await
            .is_err());
    }

    #[tokio::test]
    async fn oauth21_discovery_dcr_pkce_s256_state_csrf_and_singleflight_force_refresh_p2_5_p2_6() {
        let dcr_calls = Arc::new(AtomicUsize::new(0));
        let token_calls = Arc::new(AtomicUsize::new(0));
        let refresh_calls = Arc::new(AtomicUsize::new(0));
        let captured_challenge = Arc::new(Mutex::new(String::new()));
        let hold_refresh = Arc::new(tokio::sync::Notify::new());
        let refresh_entered = Arc::new(tokio::sync::Notify::new());
        let gate_refresh = Arc::new(AtomicBool::new(false));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://{addr}");

        let base_prm = base.clone();
        let base_as = base.clone();
        let dcr_c = dcr_calls.clone();
        let tok_c = token_calls.clone();
        let ref_c = refresh_calls.clone();
        let challenge_store = captured_challenge.clone();
        let hold_r = hold_refresh.clone();
        let entered_r = refresh_entered.clone();
        let gate_r = gate_refresh.clone();

        let mock_oauth = Router::new()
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
                    let hold = hold_r.clone();
                    let entered = entered_r.clone();
                    let gated = gate_r.clone();
                    async move {
                        match form.get("grant_type").map(String::as_str) {
                            Some("authorization_code") => {
                                tc.fetch_add(1, Ordering::SeqCst);
                                let verifier = form.get("code_verifier").expect("PKCE code_verifier");
                                assert!(verifier.len() >= 43);
                                assert_eq!(pkce_s256_challenge(verifier), ch.lock().clone());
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
                                if gated.load(Ordering::SeqCst) {
                                    entered.notify_one();
                                    hold.notified().await;
                                }
                                let n = rc.fetch_add(1, Ordering::SeqCst) + 1;
                                (
                                    StatusCode::OK,
                                    Json(json!({
                                        "access_token": format!("refreshed_oauth_access_token_v{}", n + 1),
                                        "refresh_token": format!("rotating_refresh_token_v{}", n + 1),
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

        let auth_url = Url::parse(&started.authorization_url).unwrap();
        let params: HashMap<String, String> = auth_url.query_pairs().into_owned().collect();
        let valid_state = params.get("state").unwrap().clone();
        *captured_challenge.lock() = params.get("code_challenge").unwrap().clone();

        assert!(broker
            .complete_oauth_callback(OAuthCallbackQuery {
                code: Some("auth_code_xyz".into()),
                state: Some("forged_csrf_state_token".into()),
                error: None,
            })
            .await
            .is_err());

        let summary = broker
            .complete_oauth_callback(OAuthCallbackQuery {
                code: Some("auth_code_xyz".into()),
                state: Some(valid_state.clone()),
                error: None,
            })
            .await
            .unwrap();
        assert!(summary.has_refresh_token);

        // Replay of consumed state fails closed.
        assert!(broker
            .complete_oauth_callback(OAuthCallbackQuery {
                code: Some("auth_code_xyz".into()),
                state: Some(valid_state),
                error: None,
            })
            .await
            .is_err());

        let binding = EndpointBinding {
            canonical_endpoint: summary.canonical_endpoint.clone(),
            account_label: "default".into(),
        };

        // 1) Expiry-skew singleflight refresh: two concurrent callers refresh once -> generation 2.
        let (inj_a, inj_b) = tokio::join!(
            broker.resolve_upstream_auth(&binding, None),
            broker.resolve_upstream_auth(&binding, None),
        );
        let inj_a = inj_a.unwrap();
        let inj_b = inj_b.unwrap();
        assert_eq!(refresh_calls.load(Ordering::SeqCst), 1);
        assert_eq!(inj_a.generation, 2);
        assert_eq!(inj_a.headers[0].1, inj_b.headers[0].1);

        // 2) `[P2-6]` True singleflight on concurrent forced refresh (`Some(seen_gen = 2)`):
        //    Even though token now has `expires_in = 3600` (not expired!), 3 concurrent 401
        //    callers passing `Some(2)` must coalesce into ONE refresh call (generation 2 -> 3)!
        let (f1, f2, f3) = tokio::join!(
            broker.resolve_upstream_auth(&binding, Some(2)),
            broker.resolve_upstream_auth(&binding, Some(2)),
            broker.resolve_upstream_auth(&binding, Some(2)),
        );
        assert_eq!(refresh_calls.load(Ordering::SeqCst), 2, "concurrent forced refreshes must coalesce");
        assert_eq!(f1.unwrap().generation, 3);
        assert_eq!(f2.unwrap().generation, 3);
        assert_eq!(f3.unwrap().generation, 3);

        // 3) `[P2-5]` Anti-resurrection: start an in-flight forced refresh (`Some(3)`), revoke the
        //    credential while `/auth/token` is paused mid-flight, then release `/auth/token`.
        //    The in-flight refresh MUST fail CAS write-back and MUST NOT resurrect the credential!
        gate_refresh.store(true, Ordering::SeqCst);
        let broker_inflight = broker.clone();
        let binding_inflight = binding.clone();
        let inflight_task = tokio::spawn(async move {
            broker_inflight
                .resolve_upstream_auth(&binding_inflight, Some(3))
                .await
        });
        refresh_entered.notified().await;

        let (_, _, removed, _) = broker.revoke_credential(&endpoint, Some("default")).unwrap();
        assert!(removed);
        hold_refresh.notify_one();

        assert!(
            inflight_task.await.unwrap().is_err(),
            "in-flight refresh must abort write-back after concurrent revocation"
        );
        assert_eq!(
            broker.credential_status(&endpoint, Some("default")).unwrap()["found"],
            false,
            "revoked credential must never be resurrected by in-flight refresh"
        );

        server_task.abort();
    }

    #[tokio::test]
    async fn ssrf_blocks_loopback_metadata_private_ip_and_allows_trusted_sibling_domain_p1_2() {
        // Verify domain suffix math on corporate domains vs public suffixes & substring tricks:
        assert!(shares_trusted_parent_domain(
            "mcpgw.knot.woa.com",
            "iam.it.woa.com"
        ));
        assert!(!shares_trusted_parent_domain(
            "mcpgw.knot.woa.com",
            "evil-woa.com"
        ));
        assert!(!shares_trusted_parent_domain("a.co.uk", "b.co.uk"));
        assert!(!shares_trusted_parent_domain("a.com.cn", "b.com.cn"));
        assert!(shares_trusted_parent_domain(
            "mcp.corp.com.cn",
            "sso.corp.com.cn"
        ));
        assert!(!shares_trusted_parent_domain("a.github.io", "b.github.io"));
        assert!(!shares_trusted_parent_domain("a.gitlab.io", "b.gitlab.io"));
        assert!(!shares_trusted_parent_domain("a.web.app", "b.web.app"));
        assert!(!shares_trusted_parent_domain(
            "a.firebaseapp.com",
            "b.firebaseapp.com"
        ));
        assert!(!shares_trusted_parent_domain(
            "a.s3.amazonaws.com",
            "b.s3.amazonaws.com"
        ));
        assert!(!shares_trusted_parent_domain(
            "a.s3.us-east-1.amazonaws.com",
            "b.s3.us-east-1.amazonaws.com"
        ));
        assert!(!shares_trusted_parent_domain(
            "bucket1.storage.googleapis.com",
            "bucket2.storage.googleapis.com"
        ));
        assert!(!shares_trusted_parent_domain(
            "tenant1.blob.core.windows.net",
            "tenant2.blob.core.windows.net"
        ));
        assert!(!shares_trusted_parent_domain(
            "a.aliyuncs.com",
            "b.aliyuncs.com"
        ));
        assert!(!shares_trusted_parent_domain(
            "a.cos.ap-guangzhou.myqcloud.com",
            "b.cos.ap-guangzhou.myqcloud.com"
        ));
        assert!(!shares_trusted_parent_domain(
            "a.s3.dualstack.us-east-1.amazonaws.com",
            "b.s3.dualstack.us-east-1.amazonaws.com"
        ));
        assert!(!shares_trusted_parent_domain(
            "a.s3-fips.us-east-1.amazonaws.com",
            "b.s3-fips.us-east-1.amazonaws.com"
        ));
        assert!(!shares_trusted_parent_domain(
            "a.s3-fips.dualstack.us-gov-west-1.amazonaws.com",
            "b.s3-fips.dualstack.us-gov-west-1.amazonaws.com"
        ));
        assert!(!shares_trusted_parent_domain(
            "a.s3.cn-north-1.amazonaws.com.cn",
            "b.s3.cn-north-1.amazonaws.com.cn"
        ));
        assert!(!shares_trusted_parent_domain(
            "a.s3-fips.cn-northwest-1.amazonaws.com.cn",
            "b.s3-fips.cn-northwest-1.amazonaws.com.cn"
        ));
        assert!(!shares_trusted_parent_domain(
            "a.amazonaws.com.cn",
            "b.amazonaws.com.cn"
        ));
        assert!(normalize_allowed_oauth_host(".s3-fips.us-east-1.amazonaws.com").is_err());
        assert!(normalize_allowed_oauth_host(".s3.cn-north-1.amazonaws.com.cn").is_err());
        assert!(normalize_allowed_oauth_host(".amazonaws.com.cn").is_err());
        assert!(!shares_trusted_parent_domain(
            "svc1.a.run.app",
            "svc2.a.run.app"
        ));
        for suffix in [
            "a.amazonaws.com",
            "a.appspot.com",
            "a.pages.dev",
            "a.workers.dev",
            "a.netlify.app",
            "a.vercel.app",
            "a.azurewebsites.net",
            "a.cloudfront.net",
            "a.myqcloud.com",
        ] {
            let peer = suffix.replacen("a.", "b.", 1);
            assert!(
                !shares_trusted_parent_domain(suffix, &peer),
                "multi-tenant suffix pair `{suffix}` vs `{peer}` must return false"
            );
        }
        assert!(!shares_trusted_parent_domain("10.0.0.1", "10.0.0.2"));

        let origin = Url::parse("https://mcpgw.knot.woa.com/tapd/").unwrap();

        // 1) Plain http:// on non-loopback endpoint is hard-rejected even on same host!
        assert!(validate_oauth_target_url(
            &origin,
            "http://mcpgw.knot.woa.com/oauth/token",
            &[],
            "token_endpoint"
        )
        .is_err());

        // 2) Loopback / link-local / metadata IP literals and hostnames are hard-rejected!
        for forbidden_url in [
            "https://127.0.0.1/oauth/token",
            "https://localhost/oauth/token",
            "https://[::1]/oauth/token",
            "https://0.0.0.0/oauth/token",
            "https://169.254.169.254/latest/meta-data/",
            "https://[::ffff:169.254.169.254]/latest/meta-data/",
            "https://[fe80::1]/oauth/token",
            "https://10.0.0.8/oauth/token",
            "https://unrelated.attacker.org/oauth/token",
        ] {
            assert!(
                validate_oauth_target_url(&origin, forbidden_url, &[], "token_endpoint").is_err(),
                "SSRF target `{forbidden_url}` must be rejected"
            );
        }

        // 3) Sibling corporate subdomain `https://iam.it.woa.com/oauth2/token` passes URL trust,
        //    AND passes DNS IP check when resolving to corporate private IP `10.12.34.56`,
        //    while STILL failing closed if `iam.it.woa.com` resolves to `127.0.0.1` or `169.254.169.254`!
        let mut dns_map = HashMap::new();
        dns_map.insert(
            "mcpgw.knot.woa.com".into(),
            vec![IpAddr::V4(Ipv4Addr::new(10, 12, 1, 10))],
        );
        dns_map.insert(
            "iam.it.woa.com".into(),
            vec![IpAddr::V4(Ipv4Addr::new(10, 12, 34, 56))],
        );
        dns_map.insert(
            "rebind-loopback.knot.woa.com".into(),
            vec![IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1))],
        );
        dns_map.insert(
            "rebind-metadata.knot.woa.com".into(),
            vec![IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254))],
        );
        dns_map.insert(
            "rebind-v6mapped.knot.woa.com".into(),
            vec![IpAddr::V6("::ffff:169.254.169.254".parse().unwrap())],
        );

        let tmp = tempfile::tempdir().unwrap();
        let broker = McpAuthBroker::with_backends_and_dns(
            tmp.path().join("vault"),
            None,
            Arc::new(MapDnsResolver { hosts: dns_map }),
        );

        // Corporate sibling subdomain resolving to intranet `10.12.34.56` is permitted & pinned!
        assert!(broker
            .pinned_oauth_client(
                &origin,
                "https://iam.it.woa.com/oauth2/token",
                &[],
                "token_endpoint"
            )
            .await
            .is_ok());

        // Same parent domain resolving to loopback or cloud metadata MUST still hard-fail!
        for rebind in [
            "https://rebind-loopback.knot.woa.com/oauth2/token",
            "https://rebind-metadata.knot.woa.com/oauth2/token",
            "https://rebind-v6mapped.knot.woa.com/oauth2/token",
        ] {
            assert!(
                broker
                    .pinned_oauth_client(&origin, rebind, &[], "token_endpoint")
                    .await
                    .is_err(),
                "DNS rebinding to loopback/metadata `{rebind}` must fail closed"
            );
        }

        // Explicit `allowed_oauth_hosts` permits an approved external IdP host, while rejecting metadata IPs.
        assert!(validate_oauth_target_url(
            &origin,
            "https://sso.partner-idp.net/oauth/token",
            &["sso.partner-idp.net".into()],
            "token_endpoint"
        )
        .is_ok());
        assert!(normalize_allowed_oauth_host("169.254.169.254").is_err());
        assert!(normalize_allowed_oauth_host(".com").is_err());
        assert!(normalize_allowed_oauth_host(".co.uk").is_err());

        // 4) Oversized OAuth metadata response (> MAX_OAUTH_RESPONSE_BYTES) fails closed!
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let big_app = Router::new().route(
            "/.well-known/oauth-protected-resource",
            get(|| async {
                let huge = "x".repeat(MAX_OAUTH_RESPONSE_BYTES + 4096);
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "application/json")],
                    format!("{{\"authorization_servers\":[\"http://127.0.0.1:1\"],\"pad\":\"{huge}\"}}"),
                )
            }),
        );
        let big_srv = tokio::spawn(async move {
            let _ = axum::serve(listener, big_app).await;
        });
        let local_broker = McpAuthBroker::with_vault_only(tmp.path().join("vault2"));
        let err = local_broker
            .discover_oauth_metadata(&Url::parse(&format!("http://{addr}/mcp")).unwrap())
            .await
            .unwrap_err();
        assert!(err.to_string().contains("limit"));
        big_srv.abort();
    }

    #[test]
    fn grant_hierarchy_p1_1_allowlist_subset_p2_3_p2_4_namespaced_read_only_and_p2_5_delete_verify() {
        let tmp = tempfile::tempdir().unwrap();
        let kc = MockKeychain::new(true);
        let broker = McpAuthBroker::with_backends(tmp.path().join("vault"), Some(kc.clone()));

        broker
            .set_credential(
                "https://mcpgw.knot.woa.com/tapd/",
                None,
                CredentialSecret::Bearer {
                    token: "tapd_secret".into(),
                },
            )
            .unwrap();
        broker
            .set_credential(
                "https://mcpgw.knot.woa.com/wiki/",
                None,
                CredentialSecret::Bearer {
                    token: "wiki_secret".into(),
                },
            )
            .unwrap();

        let mut extra = BTreeMap::new();
        extra.insert(
            "wiki".into(),
            ("https://mcpgw.knot.woa.com/wiki/".into(), None),
        );

        // Multi-server `read_only` grant rejects ambiguous unqualified allowlist entries (`[P2-4]`).
        assert!(broker
            .mint_grant(
                GrantSource::Endpoint {
                    endpoint: "https://mcpgw.knot.woa.com/tapd/".into(),
                    account_label: None,
                    server_name: Some("tapd".into()),
                    inherit_to_children: true,
                    extra_servers: extra.clone(),
                },
                GrantScope {
                    allowed_servers: vec!["tapd".into(), "wiki".into()],
                    read_only: true,
                    read_only_allowlist: vec!["search".into()],
                    ..GrantScope::default()
                },
            )
            .is_err());

        // `[P1-1]`: Parent grant with `read_only=true` and EMPTY allowlist (`[]`):
        // Child attempting to add ANY allowlist entry MUST be rejected!
        let ro_parent_empty = broker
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
                    read_only: true,
                    read_only_allowlist: Vec::new(),
                    ..GrantScope::default()
                },
            )
            .unwrap();
        assert!(
            broker
                .mint_grant(
                    GrantSource::ParentGrant {
                        parent_grant_id: ro_parent_empty.grant_id.clone(),
                        inherit_to_children: false,
                    },
                    GrantScope {
                        read_only: true,
                        read_only_allowlist: vec!["sneaky_unannotated_tool".into()],
                        ..GrantScope::default()
                    },
                )
                .is_err(),
            "P1-1: child must not bypass empty parent read_only_allowlist"
        );

        // `[P2-4]`: Server-namespaced allowlist (`tapd:search`) must NOT authorize `wiki`'s `search`!
        let multi_ro = broker
            .mint_grant(
                GrantSource::Endpoint {
                    endpoint: "https://mcpgw.knot.woa.com/tapd/".into(),
                    account_label: None,
                    server_name: Some("tapd".into()),
                    inherit_to_children: true,
                    extra_servers: extra,
                },
                GrantScope {
                    allowed_servers: vec!["tapd".into(), "wiki".into()],
                    read_only: true,
                    read_only_allowlist: vec!["tapd:search".into()],
                    ..GrantScope::default()
                },
            )
            .unwrap();
        let auth_multi = broker
            .authenticate_grant(Some(&multi_ro.grant_id), &multi_ro.grant_token)
            .unwrap();
        assert!(broker
            .enforce_jsonrpc_policy(
                &auth_multi,
                Some("tapd"),
                &json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search"}})
            )
            .is_ok());
        assert!(
            broker
                .enforce_jsonrpc_policy(
                    &auth_multi,
                    Some("wiki"),
                    &json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search"}})
                )
                .is_err(),
            "P2-4: allowlist for `tapd:search` must not leak to server `wiki`"
        );

        // `[P2-4]`: Leading/trailing whitespace in tool name (`" search "`) must fail closed!
        assert!(broker
            .enforce_jsonrpc_policy(
                &auth_multi,
                Some("tapd"),
                &json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":" search"}})
            )
            .is_err());
        assert!(broker
            .enforce_jsonrpc_policy(
                &auth_multi,
                Some("tapd"),
                &json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"search "}})
            )
            .is_err());

        // `[P2-3]`: `logging/setLevel` must be blocked under `read_only` grants!
        assert!(broker
            .enforce_jsonrpc_policy(
                &auth_multi,
                Some("tapd"),
                &json!({"jsonrpc":"2.0","id":5,"method":"logging/setLevel","params":{"level":"debug"}})
            )
            .is_err());

        // `[P2-4]`: Non-standard top-level `readOnly: true` / `readOnlyHint: true` (outside `annotations`)
        // MUST be rejected fail-closed; only `annotations.readOnlyHint == true` is accepted!
        broker.record_tools_metadata(
            &multi_ro.grant_id,
            Some("wiki"),
            &json!({
                "jsonrpc": "2.0",
                "id": 6,
                "result": {
                    "tools": [
                        {"name": "top_level_fake_ro", "readOnly": true, "readOnlyHint": true},
                        {"name": "standard_ro", "annotations": {"readOnlyHint": true, "destructiveHint": false}}
                    ]
                }
            }),
        );
        assert!(broker
            .enforce_jsonrpc_policy(
                &auth_multi,
                Some("wiki"),
                &json!({"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"top_level_fake_ro"}})
            )
            .is_err());
        assert!(broker
            .enforce_jsonrpc_policy(
                &auth_multi,
                Some("wiki"),
                &json!({"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"standard_ro"}})
            )
            .is_ok());

        // `[P2-5]`: If Keychain delete fails during `revoke_credential`, grants are STILL revoked
        // first, AND the deletion failure is surfaced (never silently swallowed!).
        kc.fail_delete.store(true, Ordering::SeqCst);
        assert!(broker
            .revoke_credential("https://mcpgw.knot.woa.com/tapd/", None)
            .is_err());
        assert_eq!(
            broker
                .authenticate_grant(Some(&multi_ro.grant_id), &multi_ro.grant_token)
                .unwrap_err(),
            GrantAuthError::Revoked,
            "P2-5: grants must already be revoked even if backend delete errors"
        );
        kc.fail_delete.store(false, Ordering::SeqCst);
        broker
            .revoke_credential("https://mcpgw.knot.woa.com/tapd/", None)
            .unwrap();
    }

    #[tokio::test]
    async fn admin_http_api_strict_mint_grant_p3_10_server_validation_p3_11_and_oauth_callback() {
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

        let unauth = client
            .post(&api_url)
            .json(&json!({"action": "list"}))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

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

        let cb_url = format!(
            "{base_url}{CALLBACK_PATH}?code=browser_code_secret_777&state={state}"
        );
        let cb_resp = client.get(&cb_url).send().await.unwrap();
        assert_eq!(cb_resp.status(), StatusCode::OK);
        let html = cb_resp.text().await.unwrap();
        for forbidden in [
            secret_access,
            secret_refresh,
            "browser_code_secret_777",
            state.as_str(),
        ] {
            assert!(!html.contains(forbidden));
        }

        // `[P3-10]`: Malformed `mint-grant` scope (e.g. `readOnly: "true"` string or unknown field)
        // MUST return HTTP 400 Bad Request rather than falling back to `read_only=false`!
        for bad_mint in [
            json!({
                "action": "mint-grant",
                "endpoint": format!("{oauth_base}/mcp"),
                "accountLabel": "team",
                "scope": {"readOnly": "true"}
            }),
            json!({
                "action": "mint-grant",
                "endpoint": format!("{oauth_base}/mcp"),
                "accountLabel": "team",
                "scope": {"read_only_typo": true}
            }),
            // `[P3-11]`: Invalid `serverName` with leading `-` or CRLF/slash must return 400!
            json!({
                "action": "mint-grant",
                "endpoint": format!("{oauth_base}/mcp"),
                "accountLabel": "team",
                "serverName": "--token=leak"
            }),
            json!({
                "action": "mint-grant",
                "endpoint": format!("{oauth_base}/mcp"),
                "accountLabel": "team",
                "serverName": "bad\r\nheader:1"
            }),
        ] {
            let bad_resp = client
                .post(&api_url)
                .bearer_auth("admin-broker-secret-token-32bytes")
                .json(&bad_mint)
                .send()
                .await
                .unwrap();
            assert_eq!(
                bad_resp.status(),
                StatusCode::BAD_REQUEST,
                "malformed mint-grant `{bad_mint}` must return 400"
            );
        }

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
        assert!(grant_id.starts_with("grant_"));
        let grant_token = minted["grantToken"].as_str().unwrap().to_owned();
        let proxy_def_str = minted["proxyDefinition"].to_string();
        assert!(!proxy_def_str.contains(secret_access));
        assert!(!proxy_def_str.contains(&grant_token));

        oauth_srv.abort();
        srv.abort();
    }

    #[tokio::test]
    async fn expired_oauth_state_www_authenticate_discovery_and_error_redaction() {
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
                    allowed_oauth_hosts: Vec::new(),
                }),
            )
            .unwrap();
        let refresh_err = broker
            .resolve_upstream_auth(
                &EndpointBinding {
                    canonical_endpoint: format!("{base}/mcp"),
                    account_label: "acct-a".into(),
                },
                None,
            )
            .await
            .unwrap_err()
            .to_string();
        assert!(!refresh_err.contains("leaked_refresh_secret_XYZ_999"));
        assert!(!refresh_err.contains("expired_access_secret_ABC"));

        srv.abort();
    }

    #[tokio::test]
    async fn revoke_partial_keychain_failure_bumps_state_revision_and_workbench_syncs_cli_configs() {
        // Part A (`[P2-5]`): Even when OS Keychain deletion fails after revoking grants and
        // writing the Vault tombstone, `revoke_credential` MUST increment `state_revision`
        // so `extension_auth::StatusCache` immediately invalidates stale `connected` hits.
        let tmp = tempfile::tempdir().unwrap();
        let kc = MockKeychain::new(true);
        let broker = McpAuthBroker::with_backends(tmp.path().join("vault"), Some(kc.clone()));
        broker
            .set_credential(
                "https://mcp.corp.example/tapd",
                Some("default"),
                CredentialSecret::Bearer {
                    token: "live_secret_token_p2_5".into(),
                },
            )
            .unwrap();
        let grant = broker
            .mint_grant(
                GrantSource::Endpoint {
                    endpoint: "https://mcp.corp.example/tapd".into(),
                    account_label: Some("default".into()),
                    server_name: Some("tapd_taihu".into()),
                    inherit_to_children: false,
                    extra_servers: BTreeMap::new(),
                },
                GrantScope::default(),
            )
            .unwrap();

        let rev_before = broker.state_revision();
        let status_cache = crate::messaging::extension_auth::StatusCache::default();
        {
            let probe = status_cache.entry(
                &json!({"id": "palm-device-toolkit", "release": "v1"}),
                &json!({"id": "p-claude", "type": "claude"}),
                "claude",
                &json!({"action": "mcp-status"}),
                rev_before,
            );
            *probe.lock().await = Some((
                std::time::Instant::now(),
                vec![json!({"name": "tapd_taihu", "status": "connected", "brokerBacked": true})],
            ));
        }

        kc.fail_delete.store(true, Ordering::SeqCst);
        let revoke_err = broker
            .revoke_credential("https://mcp.corp.example/tapd", Some("default"))
            .expect_err("Keychain delete failure must still return Err");
        assert!(revoke_err.to_string().contains("OS Keychain"));
        assert!(
            broker.state_revision() > rev_before,
            "P2-5: state_revision must increment even when Keychain deletion fails"
        );
        let post_revoke_probe = status_cache.entry(
            &json!({"id": "palm-device-toolkit", "release": "v1"}),
            &json!({"id": "p-claude", "type": "claude"}),
            "claude",
            &json!({"action": "mcp-status"}),
            broker.state_revision(),
        );
        assert!(
            post_revoke_probe.lock().await.is_none(),
            "P2-5: StatusCache must immediately miss stale connected entry even when Keychain delete fails"
        );
        assert!(
            broker
                .authenticate_grant(Some(&grant.grant_id), &grant.grant_token)
                .is_err(),
            "dependent grant must already be revoked"
        );
        let status_after = broker
            .credential_status("https://mcp.corp.example/tapd", Some("default"))
            .unwrap();
        assert_eq!(status_after["found"], false);

        // Part B (`[P1-1]`): Workbench `set-secret` / `sync-cli-configs` / `revoke` materialize
        // zero-secret proxy definitions into all 5 CLI config files, preserve foreign user
        // entries, report per-CLI errors without swallowing them, and clean up on `revoke`.
        let hub_root = tempfile::tempdir().unwrap();
        let home = hub_root.path().join("home");
        std::fs::create_dir_all(home.join(".cursor")).unwrap();
        std::fs::write(
            home.join(".cursor/mcp.json"),
            r#"{"mcpServers":{"user_owned_tool":{"command":"node","args":["tool.js"]}}}"#,
        )
        .unwrap();

        let ctx = crate::build_test_ctx(Default::default(), "admin-test".into());
        let hub = Hub::open_with_agent_home(
            super::super::Config {
                node_id: "broker-cli-sync-test".into(),
                database: hub_root.path().join("workbench.sqlite"),
                peers: vec![],
            },
            &ctx,
            home.clone(),
        )
        .unwrap();

        let headers = HeaderMap::new();
        // Reserved name `kode-messaging` (`[P3-7]`) must be rejected:
        assert!(execute_admin_action(
            &hub,
            &headers,
            json!({
                "action": "set-secret",
                "endpoint": "https://mcp.corp.example/tapd",
                "serverName": "kode-messaging",
                "authMode": "bearer",
                "token": "secret_should_not_sync"
            })
        )
        .await
        .is_err());

        let set_res = execute_admin_action(
            &hub,
            &headers,
            json!({
                "action": "set-secret",
                "endpoint": "https://mcp.corp.example/tapd",
                "serverName": "tapd_taihu",
                "authMode": "bearer",
                "token": "top_secret_upstream_bearer_tok"
            }),
        )
        .await
        .unwrap();
        assert_eq!(set_res["saved"], true);
        assert_eq!(set_res["cliSync"]["updated"].as_array().unwrap().len(), 5);
        assert!(set_res["cliSync"]["errors"].as_array().unwrap().is_empty());

        let expected_tapd_var =
            super::super::mcp_proxy::server_scoped_token_env_var("tapd_taihu");
        for (cli, cfg_path) in crate::headless_mcp::cli_named_mcp_config_targets(&home, None) {
            let content = std::fs::read_to_string(&cfg_path)
                .unwrap_or_else(|e| panic!("expected {cli} config at {}: {e}", cfg_path.display()));
            assert!(content.contains("tapd_taihu"));
            assert!(content.contains("--mcp-proxy"));
            assert!(!content.contains("top_secret_upstream_bearer_tok"));
            assert!(!content.contains("kmg_"));
            if cli != "codex" {
                assert!(
                    content.contains(&format!("${{env:{expected_tapd_var}}}")),
                    "{cli} must include isolated grant token env placeholder"
                );
            }
        }

        // Corrupt `.codebuddy/mcp.json` and call explicit `sync-cli-configs` (`loopback-http`):
        // error on `codebuddy` must NOT be swallowed while remaining 4 CLIs update cleanly!
        std::fs::write(home.join(".codebuddy/mcp.json"), "{ broken_json").unwrap();
        let explicit_sync = execute_admin_action(
            &hub,
            &headers,
            json!({
                "action": "sync-cli-configs",
                "transport": "loopback-http",
            }),
        )
        .await
        .unwrap();
        assert_eq!(explicit_sync["synced"], true);
        assert_eq!(
            explicit_sync["cliSync"]["updated"].as_array().unwrap().len(),
            4
        );
        assert_eq!(
            explicit_sync["cliSync"]["errors"].as_array().unwrap().len(),
            1
        );
        assert!(explicit_sync["cliSync"]["errors"][0]
            .as_str()
            .unwrap()
            .contains("codebuddy"));

        // Fix `.codebuddy/mcp.json` back via `sync-cli-configs`, then `revoke`:
        std::fs::remove_file(home.join(".codebuddy/mcp.json")).unwrap();
        let resync = execute_admin_action(
            &hub,
            &headers,
            json!({ "action": "sync-cli-configs" }),
        )
        .await
        .unwrap();
        assert_eq!(resync["cliSync"]["updated"].as_array().unwrap().len(), 5);

        let revoke_res = execute_admin_action(
            &hub,
            &headers,
            json!({
                "action": "revoke",
                "endpoint": "https://mcp.corp.example/tapd"
            }),
        )
        .await
        .unwrap();
        assert_eq!(revoke_res["revoked"], true);
        assert_eq!(revoke_res["cliSync"]["removed"].as_array().unwrap().len(), 5);

        for (cli, cfg_path) in crate::headless_mcp::cli_named_mcp_config_targets(&home, None) {
            let content = std::fs::read_to_string(&cfg_path).unwrap();
            assert!(
                !content.contains("tapd_taihu"),
                "managed tapd_taihu entry must be removed from {cli} on revoke"
            );
        }
        let cursor_after: Value =
            serde_json::from_str(&std::fs::read_to_string(home.join(".cursor/mcp.json")).unwrap())
                .unwrap();
        assert_eq!(
            cursor_after["mcpServers"]["user_owned_tool"]["command"],
            "node",
            "foreign user entry must survive revoke untouched"
        );
        hub.mcp_broker.shutdown_proxy();
    }

    #[tokio::test]
    async fn concurrent_cli_sync_serialization_foo_bar_dot_env_keys_and_last_cli_sync_errors_p2_2_p2_4_p2_5() {
        let hub_root = tempfile::tempdir().unwrap();
        let home = hub_root.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "admin-test".into());
        let hub = Hub::open_with_agent_home(
            super::super::Config {
                node_id: "broker-concurrent-sync-test".into(),
                database: hub_root.path().join("workbench.sqlite"),
                peers: vec![],
            },
            &ctx,
            home.clone(),
        )
        .unwrap();

        let key_dash = super::super::mcp_proxy::server_scoped_token_env_var("foo-bar");
        let key_dot = super::super::mcp_proxy::server_scoped_token_env_var("foo.bar");
        assert_ne!(
            key_dash, key_dot,
            "P2-4: foo-bar and foo.bar must produce distinct server-scoped env keys"
        );

        let headers = HeaderMap::new();
        // `[P2-5]`: Concurrently save & sync `foo-bar` and `foo.bar` plus 6 concurrent
        // `sync-cli-configs` (`includeProcessEnv: true`) calls!
        hub.mcp_broker.record_endpoint_server_name(
            "https://mcp.example.com/dash",
            None,
            "foo-bar",
        );
        hub.mcp_broker.record_endpoint_server_name(
            "https://mcp.example.com/dot",
            None,
            "foo.bar",
        );
        hub.mcp_broker
            .set_credential_inner(
                "https://mcp.example.com/dash",
                None,
                CredentialSecret::Bearer {
                    token: "secret_dash_upstream".into(),
                },
                false,
            )
            .unwrap();
        hub.mcp_broker
            .set_credential_inner(
                "https://mcp.example.com/dot",
                None,
                CredentialSecret::Bearer {
                    token: "secret_dot_upstream".into(),
                },
                false,
            )
            .unwrap();

        let mut tasks = Vec::new();
        for idx in 0..8usize {
            let hub_c = hub.clone();
            let h_c = headers.clone();
            tasks.push(tokio::spawn(async move {
                let body = match idx % 3 {
                    0 => json!({
                        "action": "sync-cli-configs",
                        "endpoint": "https://mcp.example.com/dash",
                        "serverName": "foo-bar",
                        "includeProcessEnv": true,
                    }),
                    1 => json!({
                        "action": "sync-cli-configs",
                        "endpoint": "https://mcp.example.com/dot",
                        "serverName": "foo.bar",
                        "includeProcessEnv": true,
                    }),
                    _ => json!({
                        "action": "sync-cli-configs",
                        "includeProcessEnv": true,
                    }),
                };
                execute_admin_action(&hub_c, &h_c, body).await.unwrap()
            }));
        }

        let mut results = Vec::new();
        for t in tasks {
            results.push(t.await.unwrap());
        }

        // Exactly ONE CLI sync grant must exist per `(endpoint, account, server_name)` (2 total):
        let active_grants = hub.mcp_broker.list_summaries(None).unwrap()["grants"]
            .as_array()
            .unwrap()
            .clone();
        assert_eq!(
            active_grants.len(),
            2,
            "P2-5: concurrent syncs must serialize get_or_mint_cli_sync_grant and mint exactly 1 grant per server, got {active_grants:?}"
        );

        let final_all = execute_admin_action(
            &hub,
            &headers,
            json!({
                "action": "sync-cli-configs",
                "includeProcessEnv": true,
            }),
        )
        .await
        .unwrap();
        assert_eq!(final_all["cliSync"]["status"], "ok");
        let proc_env = final_all["cliSync"]["processEnv"].as_object().unwrap();
        let tok_dash = proc_env.get(&key_dash).and_then(Value::as_str).unwrap();
        let tok_dot = proc_env.get(&key_dot).and_then(Value::as_str).unwrap();
        assert_ne!(tok_dash, tok_dot);

        // Verify all 5 CLI config files on disk retain BOTH `foo-bar` and `foo.bar` simultaneously,
        // and each server's `grant_id` on disk authenticates its exact `processEnv` token!
        for (cli, cfg_path) in crate::headless_mcp::cli_named_mcp_config_targets(&home, None) {
            let raw = std::fs::read_to_string(&cfg_path).unwrap();
            assert!(
                raw.contains("foo-bar") && raw.contains("foo.bar"),
                "P2-5: {cli} config must retain both foo-bar and foo.bar after concurrent syncs"
            );
            assert!(raw.contains(&key_dash) && raw.contains(&key_dot));
        }
        let cursor_json: Value =
            serde_json::from_str(&std::fs::read_to_string(home.join(".cursor/mcp.json")).unwrap())
                .unwrap();
        let disk_gid_dash = cursor_json["mcpServers"]["foo-bar"]["args"][2]
            .as_str()
            .unwrap();
        let disk_gid_dot = cursor_json["mcpServers"]["foo.bar"]["args"][2]
            .as_str()
            .unwrap();
        assert!(hub
            .mcp_broker
            .authenticate_grant(Some(disk_gid_dash), tok_dash)
            .is_ok());
        assert!(hub
            .mcp_broker
            .authenticate_grant(Some(disk_gid_dot), tok_dot)
            .is_ok());

        for r in &results {
            let penv = r["cliSync"]["processEnv"].as_object().unwrap();
            if let Some(td) = penv.get(&key_dash).and_then(Value::as_str) {
                assert_eq!(td, tok_dash, "P2-5: processEnv token for foo-bar must never mismatch disk grant");
            }
            if let Some(tdot) = penv.get(&key_dot).and_then(Value::as_str) {
                assert_eq!(tdot, tok_dot, "P2-5: processEnv token for foo.bar must never mismatch disk grant");
            }
        }

        // `[P2-2]`: Direct `set_credential` records structured `status: "error"` in `last_cli_sync_report`
        // rather than silently discarding CLI config failures with `let _ =`!
        std::fs::write(home.join(".claude.json"), "{ invalid json").unwrap();
        hub.mcp_broker
            .set_credential(
                "https://mcp.example.com/dash",
                None,
                CredentialSecret::Bearer {
                    token: "rotated_dash_secret".into(),
                },
            )
            .unwrap();
        let last_rep = hub.mcp_broker.last_cli_sync_report().unwrap();
        assert_eq!(last_rep["status"], "error");
        assert!(!last_rep["errors"].as_array().unwrap().is_empty());
        assert!(
            !last_rep.to_string().contains("rotated_dash_secret")
                && !last_rep.to_string().contains("kmg_")
        );

        hub.mcp_broker.shutdown_proxy();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_async_sync_vs_revoke_and_native_only_leaves_zero_cli_proxy_residue() {
        let hub_root = tempfile::tempdir().unwrap();
        let home = hub_root.path().join("home");
        std::fs::create_dir_all(home.join(".cursor")).unwrap();
        // Seed a user-owned foreign entry that must survive every sync/revoke/NativeOnly round:
        std::fs::write(
            home.join(".cursor/mcp.json"),
            r#"{"mcpServers":{"user_custom_srv":{"command":"node","args":["custom.js"]}}}"#,
        )
        .unwrap();

        let ctx = crate::build_test_ctx(Default::default(), "admin-race-test".into());
        let hub = Hub::open_with_agent_home(
            super::super::Config {
                node_id: "broker-sync-revoke-race-test".into(),
                database: hub_root.path().join("workbench.sqlite"),
                peers: vec![],
            },
            &ctx,
            home.clone(),
        )
        .unwrap();

        let headers = HeaderMap::new();
        // Keep one permanent shareable credential (`surviving_srv`) alive across all rounds:
        execute_admin_action(
            &hub,
            &headers,
            json!({
                "action": "set-secret",
                "endpoint": "https://mcp.example.com/race-keep",
                "serverName": "surviving_srv",
                "authMode": "bearer",
                "token": "secret_keep_alive",
            }),
        )
        .await
        .unwrap();

        // Run 12 barrier-synchronized concurrent rounds interleaving async `sync-cli-configs`
        // (both targeted and full `sync_all`), direct `sync_hub_cli_configs_for_endpoint`,
        // blocking `reconcile_attached_hub_cli_configs`, `revoke`, and `set-secret` (`native-only`).
        for round in 0..12usize {
            execute_admin_action(
                &hub,
                &headers,
                json!({
                    "action": "set-secret",
                    "endpoint": "https://mcp.example.com/race-revoke",
                    "serverName": "revoked_srv",
                    "authMode": "bearer",
                    "token": format!("secret_to_revoke_{round}"),
                }),
            )
            .await
            .unwrap();
            execute_admin_action(
                &hub,
                &headers,
                json!({
                    "action": "set-secret",
                    "endpoint": "https://mcp.example.com/race-native",
                    "serverName": "native_srv",
                    "authMode": "bearer",
                    "token": format!("secret_to_native_{round}"),
                }),
            )
            .await
            .unwrap();

            // Pre-verify both `revoked_srv` and `native_srv` exist on disk before racing:
            for (cli, cfg_path) in crate::headless_mcp::cli_named_mcp_config_targets(&home, None) {
                let raw = std::fs::read_to_string(&cfg_path).unwrap();
                assert!(
                    raw.contains("revoked_srv") && raw.contains("native_srv"),
                    "round {round} pre-check: {cli} must have both entries before race"
                );
            }

            let barrier = Arc::new(tokio::sync::Barrier::new(7));

            // Task 1: Async targeted `sync-cli-configs` for `revoked_srv`
            let t_sync_rev = {
                let (h, hd, b) = (hub.clone(), headers.clone(), barrier.clone());
                tokio::spawn(async move {
                    b.wait().await;
                    execute_admin_action(
                        &h,
                        &hd,
                        json!({
                            "action": "sync-cli-configs",
                            "endpoint": "https://mcp.example.com/race-revoke",
                            "serverName": "revoked_srv",
                            "includeProcessEnv": true,
                        }),
                    )
                    .await
                    .unwrap();
                })
            };

            // Task 2: Async targeted `sync-cli-configs` for `native_srv`
            let t_sync_nat = {
                let (h, hd, b) = (hub.clone(), headers.clone(), barrier.clone());
                tokio::spawn(async move {
                    b.wait().await;
                    execute_admin_action(
                        &h,
                        &hd,
                        json!({
                            "action": "sync-cli-configs",
                            "endpoint": "https://mcp.example.com/race-native",
                            "serverName": "native_srv",
                            "includeProcessEnv": true,
                        }),
                    )
                    .await
                    .unwrap();
                })
            };

            // Task 3: Async full `sync-cli-configs` (`sync_all_hub_cli_configs`)
            let t_sync_all = {
                let (h, hd, b) = (hub.clone(), headers.clone(), barrier.clone());
                tokio::spawn(async move {
                    b.wait().await;
                    execute_admin_action(
                        &h,
                        &hd,
                        json!({
                            "action": "sync-cli-configs",
                            "includeProcessEnv": true,
                        }),
                    )
                    .await
                    .unwrap();
                })
            };

            // Task 4: Direct async `sync_hub_cli_configs_for_endpoint` for `race-revoke`
            let t_direct_sync = {
                let (h, b) = (hub.clone(), barrier.clone());
                tokio::spawn(async move {
                    b.wait().await;
                    sync_hub_cli_configs_for_endpoint(
                        &h,
                        "https://mcp.example.com/race-revoke",
                        "default",
                        Some("revoked_srv"),
                        crate::headless_mcp::ProxySyncTransport::Stdio,
                        false,
                    )
                    .await
                    .unwrap();
                })
            };

            // Task 5: Synchronous `reconcile_attached_hub_cli_configs` (`extensions.rs:400` path)
            let t_reconcile = {
                let (h, b) = (hub.clone(), barrier.clone());
                tokio::spawn(async move {
                    b.wait().await;
                    tokio::task::spawn_blocking(move || {
                        let rep = h.mcp_broker.reconcile_attached_hub_cli_configs();
                        assert_eq!(rep["status"], "ok");
                    })
                    .await
                    .unwrap();
                })
            };

            // Task 6: Concurrent `revoke` on `race-revoke`
            let t_revoke = {
                let (h, hd, b) = (hub.clone(), headers.clone(), barrier.clone());
                tokio::spawn(async move {
                    b.wait().await;
                    if round % 2 == 0 {
                        tokio::task::yield_now().await;
                    }
                    execute_admin_action(
                        &h,
                        &hd,
                        json!({
                            "action": "revoke",
                            "endpoint": "https://mcp.example.com/race-revoke",
                        }),
                    )
                    .await
                    .unwrap();
                })
            };

            // Task 7: Concurrent `set-secret` switching `race-native` to `native-only`
            let t_native = {
                let (h, hd, b) = (hub.clone(), headers.clone(), barrier.clone());
                tokio::spawn(async move {
                    b.wait().await;
                    if round % 2 == 1 {
                        tokio::task::yield_now().await;
                    }
                    execute_admin_action(
                        &h,
                        &hd,
                        json!({
                            "action": "set-secret",
                            "endpoint": "https://mcp.example.com/race-native",
                            "authMode": "native-only",
                        }),
                    )
                    .await
                    .unwrap();
                })
            };

            let (r1, r2, r3, r4, r5, r6, r7) = tokio::join!(
                t_sync_rev,
                t_sync_nat,
                t_sync_all,
                t_direct_sync,
                t_reconcile,
                t_revoke,
                t_native
            );
            r1.unwrap();
            r2.unwrap();
            r3.unwrap();
            r4.unwrap();
            r5.unwrap();
            r6.unwrap();
            r7.unwrap();

            // `[P2-5]` Invariant: Once `revoke` and `native-only` AND all racing syncs settle,
            // ALL 5 CLI config files MUST have ZERO residual proxy entries for `revoked_srv` or
            // `native_srv` (or their derived fallback slugs), while `surviving_srv` and foreign
            // `user_custom_srv` remain completely intact!
            for (cli, cfg_path) in crate::headless_mcp::cli_named_mcp_config_targets(&home, None) {
                let raw = std::fs::read_to_string(&cfg_path).unwrap();
                assert!(
                    !raw.contains("revoked_srv")
                        && !raw.contains("broker_mcp_example_com_race_revoke"),
                    "round {round}: {cli} config retained stale revoked_srv entry after sync/revoke race:\n{raw}"
                );
                assert!(
                    !raw.contains("native_srv")
                        && !raw.contains("broker_mcp_example_com_race_native"),
                    "round {round}: {cli} config retained stale native_srv entry after sync/NativeOnly race:\n{raw}"
                );
                assert!(
                    raw.contains("surviving_srv"),
                    "round {round}: {cli} config lost surviving_srv:\n{raw}"
                );
            }
            let cursor_json: Value = serde_json::from_str(
                &std::fs::read_to_string(home.join(".cursor/mcp.json")).unwrap(),
            )
            .unwrap();
            assert_eq!(
                cursor_json["mcpServers"]["user_custom_srv"]["command"],
                "node"
            );

            // Also assert ZERO active grants remain for `race-revoke` or `race-native`:
            let active_grants = hub.mcp_broker.list_summaries(None).unwrap()["grants"]
                .as_array()
                .unwrap()
                .clone();
            assert!(
                active_grants.iter().all(|g| {
                    g["defaultEndpoint"] != "https://mcp.example.com/race-revoke"
                        && g["defaultEndpoint"] != "https://mcp.example.com/race-native"
                }),
                "round {round}: stale grants remained for revoked/native-only endpoints: {active_grants:?}"
            );
        }

        hub.mcp_broker.shutdown_proxy();
    }
}
