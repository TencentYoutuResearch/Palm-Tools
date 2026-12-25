//! Pairing codes, binding lifetime and retention.
//!
//! A phone reaches one desktop through a binding. The binding carries exactly
//! the scopes its pairing code requested, expires unless the phone rotates it,
//! and can be revoked from the desktop. This module also owns the lifetimes of
//! what the server keeps: token hashes and conversation text stay in a private
//! file for as long as they are useful, and no longer.
use super::*;

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

#[derive(Deserialize)]
pub(super) struct PairingCreateReq {
    #[serde(default)]
    scopes: Vec<String>,
}

#[derive(Debug, Serialize)]
pub(super) struct PairingResp {
    pairing_id: String,
    secret: String,
    uri: String,
    expires_at: u64,
}

const BINDING_LIMIT_DETAIL: &str =
    "this desktop already has the maximum number of paired phones; revoke one from the desktop and pair again";

/// Scopes a claim receives for a pairing code. No request means the phone
/// scopes; the one scope that reaches other Workers is only ever issued to a
/// desktop, over its own device bearer.
fn pairing_scopes(requested: &[String]) -> Result<Vec<String>, ApiError> {
    if requested.is_empty() {
        return Ok(MOBILE_SCOPES.iter().map(|v| (*v).to_string()).collect());
    }
    validate_scopes(requested)
}

fn scopes_json(scopes: &[String]) -> Result<String, ApiError> {
    serde_json::to_string(scopes)
        .map_err(|_| ApiError::Internal("scope serialization failed".into()))
}

/// Phone bindings of `device_id` that can still authenticate.
pub(super) fn live_binding_count(
    db: &Connection,
    device_id: &str,
    now: u64,
) -> rusqlite::Result<i64> {
    db.query_row(
        "SELECT COUNT(*) FROM bindings
         WHERE device_id=?1 AND revoked_at IS NULL AND id NOT LIKE 'desktop-monitor-%'
           AND (expires_at IS NULL OR expires_at>?2)",
        params![device_id, now as i64],
        |row| row.get(0),
    )
}

pub(super) async fn create_pairing(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(device_id): Path<String>,
    headers: HeaderMap,
    Json(req): Json<PairingCreateReq>,
) -> Result<Json<PairingResp>, ApiError> {
    let token = bearer(&headers).ok_or(ApiError::Unauthorized)?;
    if !state.device_authorized(&device_id, &token)? {
        return Err(ApiError::Unauthorized);
    }
    let scopes = pairing_scopes(&req.scopes)?;
    let scopes_json = scopes_json(&scopes)?;
    // Say so here, where the person still sees the desktop, instead of on the
    // phone after it scanned a code that cannot be claimed.
    if live_binding_count(&state.inner.db.lock(), &device_id, now_ms())?
        >= state.inner.policy.lock().max_bindings as i64
    {
        return Err(ApiError::Conflict(BINDING_LIMIT_DETAIL.into()));
    }
    let pairing_id = format!("pair_{}", Uuid::new_v4().simple());
    let secret = random_token("kp");
    let expires_at = now_ms() + PAIRING_TTL_MS;
    {
        let db = state.inner.db.lock();
        db.execute(
            "INSERT INTO pairings(id, device_id, secret_hash, expires_at, scopes_json)
             VALUES(?1, ?2, ?3, ?4, ?5)",
            params![
                pairing_id,
                device_id,
                token_hash(&secret),
                expires_at as i64,
                scopes_json
            ],
        )?;
    }
    let uri = format!(
        "kode://cloud-pair?server={}&pairing_id={}&secret={}&scopes={}",
        url::form_urlencoded::byte_serialize(state.inner.public_url.as_bytes()).collect::<String>(),
        pairing_id,
        url::form_urlencoded::byte_serialize(secret.as_bytes()).collect::<String>(),
        url::form_urlencoded::byte_serialize(scopes_json.as_bytes()).collect::<String>()
    );
    Ok(Json(PairingResp {
        pairing_id,
        secret,
        uri,
        expires_at,
    }))
}

#[derive(Deserialize)]
pub(super) struct ClaimPairingReq {
    secret: String,
    mobile_name: String,
}

#[derive(Serialize)]
pub(super) struct ClaimPairingResp {
    server_url: String,
    device_id: String,
    device_name: String,
    access_token: String,
    scopes: Vec<String>,
    /// When the access token stops working unless the phone rotates it.
    expires_at: u64,
}

pub(super) async fn claim_pairing(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(pairing_id): Path<String>,
    Json(req): Json<ClaimPairingReq>,
) -> Result<Json<ClaimPairingResp>, ApiError> {
    if req.secret.is_empty() || req.mobile_name.trim().is_empty() {
        return Err(ApiError::BadRequest(
            "secret and mobile_name are required".into(),
        ));
    }
    let access_token = random_token("kmob");
    let binding_id = format!("bind_{}", Uuid::new_v4().simple());
    let policy = state.inner.policy.lock().clone();
    let (device_id, device_name, scopes, expires_at) = {
        let mut db = state.inner.db.lock();
        let tx = db.transaction()?;
        let row = tx
            .query_row(
                "SELECT p.device_id, d.name, p.secret_hash, p.expires_at, p.claimed_at, p.scopes_json
                 FROM pairings p JOIN devices d ON d.id=p.device_id
                 WHERE p.id=?1 AND d.revoked_at IS NULL",
                [pairing_id.as_str()],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, Option<i64>>(4)?,
                        row.get::<_, String>(5)?,
                    ))
                },
            )
            .optional()?;
        let Some((device_id, device_name, expected, pairing_expires_at, claimed_at, stored)) = row
        else {
            return Err(ApiError::NotFound("pairing not found".into()));
        };
        let now = now_ms();
        if claimed_at.is_some() {
            return Err(ApiError::Conflict("pairing already claimed".into()));
        }
        if pairing_expires_at < now as i64 {
            return Err(ApiError::Conflict("pairing expired".into()));
        }
        if !constant_eq(&expected, &token_hash(&req.secret)) {
            return Err(ApiError::Unauthorized);
        }
        // The claim issues what the desktop asked for when it created the
        // code and nothing more. A code from before scopes were recorded
        // carries none, which means the phone scopes.
        let requested: Vec<String> = serde_json::from_str(&stored)
            .map_err(|_| ApiError::Internal("invalid pairing scopes".into()))?;
        let scopes = pairing_scopes(&requested)?;
        if live_binding_count(&tx, &device_id, now)? >= policy.max_bindings as i64 {
            return Err(ApiError::Conflict(BINDING_LIMIT_DETAIL.into()));
        }
        let expires_at = now + policy.binding_ttl_ms;
        tx.execute(
            "UPDATE pairings SET claimed_at=?1 WHERE id=?2 AND claimed_at IS NULL",
            params![now as i64, pairing_id],
        )?;
        tx.execute(
            "INSERT INTO bindings(id, device_id, mobile_name, token_hash, scopes_json, created_at,
                expires_at, last_used_at)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?6)",
            params![
                binding_id,
                device_id,
                req.mobile_name.trim(),
                token_hash(&access_token),
                scopes_json(&scopes)?,
                now as i64,
                expires_at as i64
            ],
        )?;
        tx.commit()?;
        (device_id, device_name, scopes, expires_at)
    };
    let binding_count = state.binding_count(&device_id)?;
    if let Some(agent) = state.inner.agents.lock().get_mut(&device_id) {
        agent.sync_enabled = true;
        let _ = agent.tx.send(ServerFrame::PairingBound { binding_count });
    }
    Ok(Json(ClaimPairingResp {
        server_url: state.inner.public_url.clone(),
        device_id,
        device_name,
        access_token,
        scopes,
        expires_at,
    }))
}

#[derive(Serialize)]
pub(super) struct CurrentBindingResp {
    binding_id: String,
    device_id: String,
    mobile_name: String,
    scopes: Vec<String>,
    created_at: u64,
    /// Absent for a binding that does not expire.
    expires_at: Option<u64>,
}

/// The binding behind the bearer, for a phone that needs to know when its
/// token expires.
pub(super) async fn current_binding(
    axum::extract::State(state): axum::extract::State<ServerState>,
    headers: HeaderMap,
) -> Result<Json<CurrentBindingResp>, ApiError> {
    let token = bearer(&headers).ok_or(ApiError::Unauthorized)?;
    let auth = state.binding_for_token(&token)?;
    let (mobile_name, created_at): (String, i64) = state.inner.db.lock().query_row(
        "SELECT mobile_name, created_at FROM bindings WHERE id=?1",
        [&auth.binding_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok(Json(CurrentBindingResp {
        binding_id: auth.binding_id,
        device_id: auth.device_id,
        mobile_name,
        scopes: auth.scopes,
        created_at: created_at.max(0) as u64,
        expires_at: auth.expires_at.map(|at| at.max(0) as u64),
    }))
}

#[derive(Serialize)]
pub(super) struct RotateTokenResp {
    access_token: String,
    expires_at: u64,
    device_id: String,
    scopes: Vec<String>,
}

/// Replaces the secret of a live phone binding. The previous secret stops
/// working at once, so a copy taken from a phone cannot outlive the rotation.
pub(super) async fn rotate_token(
    axum::extract::State(state): axum::extract::State<ServerState>,
    headers: HeaderMap,
) -> Result<Json<RotateTokenResp>, ApiError> {
    let token = bearer(&headers).ok_or(ApiError::Unauthorized)?;
    let auth = state.binding_for_token(&token)?;
    if auth.binding_id.starts_with("desktop-monitor-") {
        return Err(ApiError::Forbidden(
            "a desktop monitor binding is managed by the desktop that created it".into(),
        ));
    }
    let access_token = random_token("kmob");
    let now = now_ms();
    let expires_at = now + state.inner.policy.lock().binding_ttl_ms;
    state.inner.db.lock().execute(
        "UPDATE bindings SET token_hash=?1, expires_at=?2, last_used_at=?3
         WHERE id=?4 AND revoked_at IS NULL",
        params![
            token_hash(&access_token),
            expires_at as i64,
            now as i64,
            auth.binding_id
        ],
    )?;
    Ok(Json(RotateTokenResp {
        access_token,
        expires_at,
        device_id: auth.device_id,
        scopes: auth.scopes,
    }))
}

pub(super) async fn revoke_current_binding(
    axum::extract::State(state): axum::extract::State<ServerState>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    let token = bearer(&headers).ok_or(ApiError::Unauthorized)?;
    let auth = state.mobile_auth(&token, "sessions.read")?;
    {
        let db = state.inner.db.lock();
        db.execute(
            "UPDATE bindings SET revoked_at=?1 WHERE id=?2 AND revoked_at IS NULL",
            params![now_ms() as i64, auth.binding_id],
        )?;
    }
    state.binding_revoked(&auth.device_id, &auth.binding_id)?;
    Ok(StatusCode::NO_CONTENT)
}

/// A desktop lists the bindings of its own device: phones it paired and the
/// monitor bindings it minted. Revoked bindings are not listed.
pub(super) async fn list_device_bindings(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path(device_id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let token = bearer(&headers).ok_or(ApiError::Unauthorized)?;
    if !state.device_authorized(&device_id, &token)? {
        return Err(ApiError::Unauthorized);
    }
    let now = now_ms() as i64;
    let rows: Vec<(String, String, String, i64, Option<i64>, Option<i64>)> = {
        let db = state.inner.db.lock();
        let mut statement = db.prepare(
            "SELECT id, mobile_name, scopes_json, created_at, last_used_at, expires_at
             FROM bindings WHERE device_id=?1 AND revoked_at IS NULL
             ORDER BY created_at, id",
        )?;
        let rows = statement
            .query_map([device_id.as_str()], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, Option<i64>>(4)?,
                    row.get::<_, Option<i64>>(5)?,
                ))
            })?
            .collect::<Result<_, _>>()?;
        rows
    };
    let bindings: Vec<Value> = rows
        .into_iter()
        .map(
            |(id, mobile_name, scopes, created_at, last_used_at, expires_at)| {
                json!({
                    "binding_id": id,
                    "mobile_name": mobile_name,
                    "scopes": serde_json::from_str::<Vec<String>>(&scopes).unwrap_or_default(),
                    "kind": if id.starts_with("desktop-monitor-") { "desktop_monitor" } else { "mobile" },
                    "created_at": created_at,
                    "last_used_at": last_used_at,
                    "expires_at": expires_at,
                    "expired": expires_at.is_some_and(|at| at <= now),
                })
            },
        )
        .collect();
    Ok(Json(json!({ "bindings": bindings })))
}

/// A desktop revokes one binding of its own device, which is how a lost phone
/// loses access without pairing every other phone again.
pub(super) async fn revoke_device_binding(
    axum::extract::State(state): axum::extract::State<ServerState>,
    Path((device_id, binding_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    let token = bearer(&headers).ok_or(ApiError::Unauthorized)?;
    if !state.device_authorized(&device_id, &token)? {
        return Err(ApiError::Unauthorized);
    }
    if binding_id.is_empty() || binding_id.len() > 200 {
        return Err(ApiError::BadRequest("invalid binding id".into()));
    }
    let revoked = state.inner.db.lock().execute(
        "UPDATE bindings SET revoked_at=?1 WHERE id=?2 AND device_id=?3 AND revoked_at IS NULL",
        params![now_ms() as i64, binding_id, device_id],
    )?;
    if revoked == 0 {
        return Err(ApiError::NotFound(format!("binding {binding_id}")));
    }
    state.binding_revoked(&device_id, &binding_id)?;
    Ok(StatusCode::NO_CONTENT)
}

impl ServerState {
    /// The live binding behind a bearer, whatever its scopes. An expired
    /// binding is refused here, so every route that authenticates a token
    /// refuses it as well.
    pub(super) fn binding_for_token(&self, token: &str) -> Result<BindingAuth, ApiError> {
        let hash = token_hash(token);
        let now = now_ms();
        let db = self.inner.db.lock();
        let row = db
            .query_row(
                "SELECT id, device_id, scopes_json, expires_at, last_used_at FROM bindings
                 WHERE token_hash=?1 AND revoked_at IS NULL",
                [hash],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<i64>>(3)?,
                        row.get::<_, Option<i64>>(4)?,
                    ))
                },
            )
            .optional()?;
        let Some((binding_id, device_id, scopes_json, expires_at, last_used_at)) = row else {
            return Err(ApiError::Unauthorized);
        };
        if expires_at.is_some_and(|at| at <= now as i64) {
            return Err(ApiError::TokenExpired);
        }
        let scopes: Vec<String> = serde_json::from_str(&scopes_json)
            .map_err(|_| ApiError::Internal("invalid binding scopes".into()))?;
        // Leave when this phone was last seen, so the desktop can tell a phone
        // in use from one that was lost. Written at most once an hour.
        if last_used_at
            .is_none_or(|at| now.saturating_sub(at.max(0) as u64) >= BINDING_TOUCH_INTERVAL_MS)
        {
            db.execute(
                "UPDATE bindings SET last_used_at=?1 WHERE id=?2",
                params![now as i64, binding_id],
            )?;
        }
        Ok(BindingAuth {
            binding_id,
            device_id,
            scopes,
            expires_at,
        })
    }

    pub(super) fn mobile_auth(
        &self,
        token: &str,
        required_scope: &str,
    ) -> Result<BindingAuth, ApiError> {
        let auth = self.binding_for_token(token)?;
        if !auth.scopes.iter().any(|scope| scope == required_scope) {
            return Err(ApiError::Forbidden(format!(
                "missing scope {required_scope}"
            )));
        }
        Ok(auth)
    }

    /// Tells the desktop and every phone of `device_id` that `binding_id` no
    /// longer authenticates.
    fn binding_revoked(&self, device_id: &str, binding_id: &str) -> Result<(), ApiError> {
        let binding_count = self.binding_count(device_id)?;
        let sync_enabled = self.sync_enabled(device_id)?;
        if let Some(agent) = self.inner.agents.lock().get_mut(device_id) {
            agent.sync_enabled = sync_enabled;
            let _ = agent.tx.send(ServerFrame::BindingChanged {
                sync_enabled,
                binding_count,
            });
        }
        self.publish_all_mobile(cloud_event(
            0,
            "binding.revoked",
            json!({"binding_id": binding_id}),
        ));
        Ok(())
    }

    /// Removes rows the mirror no longer needs. Age rules come first; then,
    /// if the database still holds more than its budget, the oldest events go
    /// until it fits. Freed pages are reused, so the file stops growing.
    pub(super) fn sweep(&self) -> Result<SweepReport, ApiError> {
        let retention = self.inner.policy.lock().retention.clone();
        let now = now_ms() as i64;
        let mut report = SweepReport::default();
        let mut db = self.inner.db.lock();
        {
            let tx = db.transaction()?;
            // A lifetime of zero keeps that kind of row forever.
            let before = |ttl: u64| (ttl > 0).then_some(now - ttl as i64);
            if let Some(cutoff) = before(retention.pairing_ttl_ms) {
                report.pairings =
                    tx.execute("DELETE FROM pairings WHERE expires_at < ?1", [cutoff])?;
            }
            if let Some(cutoff) = before(retention.command_ttl_ms) {
                report.commands = tx.execute(
                    "DELETE FROM commands
                     WHERE updated_at < ?1 AND status IN ('executed','failed','expired')",
                    [cutoff],
                )?;
            }
            if let Some(cutoff) = before(retention.create_ttl_ms) {
                report.session_creates = tx.execute(
                    "DELETE FROM session_creates WHERE created_at < ?1 AND status_code IS NOT NULL",
                    [cutoff],
                )?;
            }
            if let Some(cutoff) = before(retention.session_ttl_ms) {
                // Events and commands reference their session, so they leave first.
                const EXITED: &str = "FROM sessions WHERE updated_at < ?1
                     AND COALESCE(json_extract(dto_json, '$.status'), 'starting')='exited'";
                report.commands += tx.execute(
                    &format!("DELETE FROM commands WHERE cloud_session_id IN (SELECT id {EXITED})"),
                    [cutoff],
                )?;
                report.events += tx.execute(
                    &format!("DELETE FROM events WHERE cloud_session_id IN (SELECT id {EXITED})"),
                    [cutoff],
                )?;
                report.sessions = tx.execute(&format!("DELETE {EXITED}"), [cutoff])?;
            }
            if let Some(cutoff) = before(retention.event_ttl_ms) {
                report.events += tx.execute("DELETE FROM events WHERE ts < ?1", [cutoff])?;
            }
            tx.commit()?;
        }
        if retention.max_db_bytes > 0 {
            // Pages only count as free once the deletion is committed, so
            // each batch is its own transaction and the size is read afresh.
            while live_bytes(&db)? > retention.max_db_bytes {
                let removed = db.execute(
                    "DELETE FROM events WHERE id IN (SELECT id FROM events ORDER BY id LIMIT 1000)",
                    [],
                )?;
                report.events += removed;
                if removed == 0 {
                    break;
                }
            }
        }
        if report != SweepReport::default() {
            tracing::info!(?report, "retention sweep");
        }
        Ok(report)
    }

    pub fn spawn_sweeper(&self) -> tokio::task::JoinHandle<()> {
        let state = self.clone();
        tokio::spawn(async move {
            let interval = state.inner.policy.lock().retention.sweep_interval_ms.max(1);
            let mut tick = tokio::time::interval(Duration::from_millis(interval));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                if let Err(error) = state.sweep() {
                    tracing::warn!(?error, "retention sweep failed");
                }
            }
        })
    }
}

const DAY_MS: u64 = 24 * 60 * 60 * 1000;
/// How long a binding's last-use time may be stale before it is written again.
const BINDING_TOUCH_INTERVAL_MS: u64 = 60 * 60 * 1000;

fn env_ms(name: &str, default: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|raw| raw.parse::<u64>().ok())
        .unwrap_or(default)
}

/// Who may connect, for how long, and what the mirror keeps.
#[derive(Debug, Clone)]
pub(super) struct Policy {
    /// A phone token lives this long unless it is rotated first.
    pub(super) binding_ttl_ms: u64,
    /// Live phone bindings one desktop may hold.
    pub(super) max_bindings: u64,
    pub(super) retention: Retention,
}

/// Durable rows are kept this long; zero keeps a kind of row forever.
#[derive(Debug, Clone)]
pub(super) struct Retention {
    pub(super) event_ttl_ms: u64,
    /// Exited sessions leave with their commands and events.
    pub(super) session_ttl_ms: u64,
    /// Terminal command receipts stay for idempotent retries.
    pub(super) command_ttl_ms: u64,
    pub(super) create_ttl_ms: u64,
    /// Unclaimed or claimed codes, counted from their expiry.
    pub(super) pairing_ttl_ms: u64,
    /// Live database bytes above which the oldest events are dropped first.
    pub(super) max_db_bytes: u64,
    pub(super) sweep_interval_ms: u64,
}

/// Database bytes that still hold data: every page not on the freelist.
fn live_bytes(db: &Connection) -> rusqlite::Result<u64> {
    let pragma = |name: &str| -> rusqlite::Result<i64> {
        db.query_row(&format!("PRAGMA {name}"), [], |row| row.get(0))
    };
    let pages = pragma("page_count")? - pragma("freelist_count")?;
    Ok(pages.max(0) as u64 * pragma("page_size")? as u64)
}

impl Policy {
    pub(super) fn from_env() -> Self {
        Self {
            binding_ttl_ms: env_ms("KODE_SYNC_BINDING_TTL_MS", 30 * DAY_MS),
            max_bindings: env_ms("KODE_SYNC_MAX_BINDINGS", 8),
            retention: Retention {
                event_ttl_ms: env_ms("KODE_SYNC_EVENT_TTL_MS", 30 * DAY_MS),
                session_ttl_ms: env_ms("KODE_SYNC_SESSION_TTL_MS", 30 * DAY_MS),
                command_ttl_ms: env_ms("KODE_SYNC_COMMAND_TTL_MS", 7 * DAY_MS),
                create_ttl_ms: env_ms("KODE_SYNC_CREATE_TTL_MS", 7 * DAY_MS),
                pairing_ttl_ms: env_ms("KODE_SYNC_PAIRING_TTL_MS", DAY_MS),
                max_db_bytes: env_ms("KODE_SYNC_MAX_DB_BYTES", 1024 * 1024 * 1024),
                sweep_interval_ms: env_ms("KODE_SYNC_SWEEP_INTERVAL_MS", 10 * 60 * 1000),
            },
        }
    }
}

/// What one retention pass removed.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct SweepReport {
    pub(super) pairings: usize,
    pub(super) commands: usize,
    pub(super) session_creates: usize,
    pub(super) events: usize,
    pub(super) sessions: usize,
}

/// A database written by an earlier server has none of the binding lifetime
/// columns. Add them, and give phone bindings that never had an expiry a full
/// window in which to rotate. Desktop monitor bindings are minted by the
/// desktop itself and stay valid until it revokes them.
pub(super) fn migrate_binding_columns(db: &Connection, policy: &Policy) -> rusqlite::Result<()> {
    add_column_if_missing(db, "pairings", "scopes_json", "TEXT NOT NULL DEFAULT '[]'")?;
    add_column_if_missing(db, "bindings", "expires_at", "INTEGER")?;
    add_column_if_missing(db, "bindings", "last_used_at", "INTEGER")?;
    db.execute(
        "UPDATE bindings SET expires_at=?1
         WHERE expires_at IS NULL AND revoked_at IS NULL AND id NOT LIKE 'desktop-monitor-%'",
        [now_ms().saturating_add(policy.binding_ttl_ms) as i64],
    )?;
    Ok(())
}

fn add_column_if_missing(
    db: &Connection,
    table: &str,
    column: &str,
    definition: &str,
) -> rusqlite::Result<()> {
    let present = db.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM pragma_table_info('{table}') WHERE name=?1)"),
        [column],
        |row| row.get::<_, bool>(0),
    )?;
    if !present {
        db.execute_batch(&format!(
            "ALTER TABLE {table} ADD COLUMN {column} {definition}"
        ))?;
    }
    Ok(())
}

pub(super) fn create_private(path: &std::path::Path) -> std::io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    options.mode(0o600);
    options.open(path)?;
    Ok(())
}

pub(super) fn restrict_file(path: &std::path::Path) -> std::io::Result<()> {
    #[cfg(unix)]
    return std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    #[cfg(not(unix))]
    {
        let _ = path;
        Ok(())
    }
}

/// The database directory belongs to this server alone, unless the database
/// was pointed at a directory shared with other programs, such as a home.
#[cfg(unix)]
pub(super) fn restrict_directory(path: &std::path::Path) -> std::io::Result<()> {
    if path.as_os_str().is_empty() {
        return Ok(());
    }
    let resolved = |candidate: &std::path::Path| std::fs::canonicalize(candidate).ok();
    let shared_with_home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .is_some_and(|home| resolved(&home).is_some() && resolved(&home) == resolved(path));
    if shared_with_home {
        return Ok(());
    }
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
}

#[cfg(not(unix))]
pub(super) fn restrict_directory(_path: &std::path::Path) -> std::io::Result<()> {
    Ok(())
}
