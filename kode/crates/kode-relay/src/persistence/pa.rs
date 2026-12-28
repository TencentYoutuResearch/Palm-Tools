//! Account-scoped durable PA records.

use anyhow::Result;
use rusqlite::{Connection, OptionalExtension};
use kode_relay_protocol::{PaRuntimeConfig, PaRuntimeUpdate};

pub(super) fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS pa_documents(user_id TEXT NOT NULL,path TEXT NOT NULL,version INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(user_id,path));
         CREATE TABLE IF NOT EXISTS pa_profile_versions (
            user_id TEXT PRIMARY KEY NOT NULL,
            version INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS pa_episode_tombstones (
            user_id TEXT NOT NULL, episode_id TEXT NOT NULL, deleted_at_ms INTEGER NOT NULL,
            PRIMARY KEY(user_id, episode_id)
         );
         CREATE TABLE IF NOT EXISTS pa_episode_clear_watermarks (
            user_id TEXT PRIMARY KEY NOT NULL, cleared_before_ms INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS pa_config_revisions (
            user_id TEXT NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL,
            payload_json TEXT NOT NULL, PRIMARY KEY(user_id, kind)
         );
         CREATE TABLE IF NOT EXISTS pa_config_revision_log (
            user_id TEXT NOT NULL, revision_id TEXT NOT NULL, kind TEXT NOT NULL,
            version INTEGER NOT NULL, lifecycle TEXT NOT NULL, body_json TEXT NOT NULL,
            PRIMARY KEY(user_id, revision_id)
         );
         CREATE INDEX IF NOT EXISTS pa_config_revision_log_version
            ON pa_config_revision_log(user_id, kind, version);
         CREATE INDEX IF NOT EXISTS pa_config_revision_log_lifecycle
            ON pa_config_revision_log(user_id, lifecycle);
         CREATE TABLE IF NOT EXISTS pa_state (
            user_id TEXT PRIMARY KEY NOT NULL,
            primary_device_id TEXT,
            pa_epoch INTEGER NOT NULL DEFAULT 0,
            lease_expires_at_ms INTEGER NOT NULL DEFAULT 0,
            active_session_cursor TEXT
         );
         CREATE TABLE IF NOT EXISTS pa_account_state (
            user_id TEXT PRIMARY KEY NOT NULL,
            backend_key TEXT,
            model TEXT,
            reasoning_effort TEXT,
            runtime_revision TEXT,
            runtime_pending INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE IF NOT EXISTS pa_pending_inbox (
            user_id TEXT NOT NULL,
            message_id TEXT NOT NULL,
            client_msg_id TEXT NOT NULL,
            target_device_id TEXT,
            consumed INTEGER NOT NULL DEFAULT 0 CHECK (consumed IN (0, 1)),
            created_at_ms INTEGER NOT NULL,
            body_json TEXT NOT NULL,
            PRIMARY KEY (user_id, message_id),
            UNIQUE (user_id, client_msg_id)
         );
         CREATE INDEX IF NOT EXISTS pa_pending_inbox_ready
           ON pa_pending_inbox(user_id, consumed, target_device_id, created_at_ms);",
    )?;

    // Databases created before reasoning effort was persisted keep the old
    // pa_account_state shape; add the nullable column once, in place.
    let columns = db
        .prepare("PRAGMA table_info(pa_account_state)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if !columns.iter().any(|name| name == "reasoning_effort") {
        db.execute_batch("ALTER TABLE pa_account_state ADD COLUMN reasoning_effort TEXT;")?;
    }
    for table in [
        "device_summaries",
        "global_proposals",
        "pa_episodes",
        "pa_threads",
        "pa_taste_slots",
        "pa_taste_meta",
        "pa_dod_rules",
        "pa_memory_facts",
        "pa_private_scopes",
    ] {
        db.execute_batch(&format!(
            "CREATE TABLE IF NOT EXISTS {table} (
                user_id TEXT NOT NULL,
                id TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL,
                version INTEGER NOT NULL DEFAULT 0,
                body_json TEXT NOT NULL,
                PRIMARY KEY (user_id, id)
             );"
        ))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_configuration_survives_reopen_and_requires_matching_primary_ack() {
        use super::super::StateDb;
        use kode_relay_protocol::DeviceStateSummary;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pa.sqlite");
        let (db, _) = StateDb::open(&path).unwrap();
        db.set_pa_runtime("a", PaRuntimeConfig {
            backend_key: Some("dsh:claude".into()),
            model: Some("old-model".into()),
            reasoning_effort: Some("high".into()),
        }).unwrap();
        let update = db.set_pa_runtime("a", PaRuntimeConfig {
            model: Some("new-model".into()),
            reasoning_effort: Some("medium".into()),
            ..Default::default()
        }).unwrap();
        assert_eq!(update.config.reasoning_effort.as_deref(), Some("medium"));
        drop(db);

        let (db, _) = StateDb::open(&path).unwrap();
        assert_eq!(db.pending_pa_runtime("a").unwrap(), Some(update.clone()));
        let mut summary = DeviceStateSummary {
            device_id: "primary".into(),
            runtime: Some(PaRuntimeConfig {
                backend_key: Some("obsolete".into()),
                model: None,
                ..Default::default()
            }),
            ..Default::default()
        };
        db.update_pa_summary("a", &summary, 1, true).unwrap();
        assert_eq!(db.read_pa_state("a", 1).unwrap().0.backend_key.as_deref(), Some("dsh:claude"));
        summary.runtime = Some(update.config);
        summary.runtime_revision = Some(update.revision);
        summary.active_session_id = Some("42".into());
        db.update_pa_summary("a", &summary, 2, true).unwrap();
        assert!(db.pending_pa_runtime("a").unwrap().is_none());
        let state = db.read_pa_state("a", 2).unwrap().0;
        assert_eq!(state.active_session_cursor.as_deref(), Some("42"));
        assert_eq!(state.model.as_deref(), Some("new-model"));
        assert_eq!(state.reasoning_effort.as_deref(), Some("medium"));
    }

    #[test]
    fn document_cas_keeps_the_winner_even_against_a_higher_stale_version(){
        let (db,_) = super::super::StateDb::open(std::path::Path::new(":memory:")).unwrap();
        let put=|version,base,content:&str| db.pa_document("a","files/SOP.md",Some(&serde_json::json!({"version":version,"base_version":base,"content":content}))).unwrap().unwrap();
        put(1,0,"first");
        assert_eq!(put(2,1,"")["content"],"");
        assert_eq!(put(88,1,"stale")["content"],"");
    }

    #[test]
    fn election_waits_for_expiry_and_increments_epoch() {
        use super::super::StateDb;
        use kode_relay_protocol::{DeviceStateSummary, ServerFrame};
        let (db, _) = StateDb::open(std::path::Path::new(":memory:")).unwrap();
        let first = DeviceStateSummary {
            device_id: "first".into(),
            ..Default::default()
        };
        let second = DeviceStateSummary {
            device_id: "second".into(),
            ..Default::default()
        };
        assert!(db
            .update_pa_summary("a", &first, 0, false)
            .unwrap()
            .is_none());
        assert!(matches!(
            db.update_pa_summary("a", &first, 0, true).unwrap(),
            Some(ServerFrame::PaLeaseGranted { pa_epoch: 1, .. })
        ));
        assert!(db
            .update_pa_summary("a", &second, 29_999, true)
            .unwrap()
            .is_none());
        assert!(matches!(
            db.update_pa_summary("a", &second, 30_000, true).unwrap(),
            Some(ServerFrame::PaLeaseGranted { pa_epoch: 2, .. })
        ));
    }

    #[test]
    fn expired_or_stale_lease_cannot_renew_or_consume() {
        use super::super::StateDb;
        let (db, _) = StateDb::open(std::path::Path::new(":memory:")).unwrap();
        db.0.lock()
            .execute_batch(
                "INSERT INTO pa_state VALUES ('a', 'desktop', 2, 30000, NULL);
             INSERT INTO pa_pending_inbox
             VALUES ('a', 'message', 'client', NULL, 0, 0, '{}');",
            )
            .unwrap();
        let ids = vec!["message".into()];
        assert!(!db.renew_pa_lease("a", "desktop", 1, 10).unwrap());
        assert!(!db.ack_pa_inbox("a", "desktop", 2, 30_000, &ids, Some("1099511628000")).unwrap());
        assert!(!db.ack_pa_inbox("b", "desktop", 2, 10, &ids, Some("1099511628000")).unwrap());
        assert!(db.renew_pa_lease("a", "desktop", 2, 10).unwrap());
        assert!(db.ack_pa_inbox("a", "desktop", 2, 30_000, &ids, Some("1099511628000")).unwrap());
        let consumed: bool =
            db.0.lock()
                .query_row(
                    "SELECT consumed FROM pa_pending_inbox WHERE user_id = 'a'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
        assert!(consumed);
    }

    #[test]
    fn pa_storage_initializes_idempotently_and_isolates_inbox_keys() {
        let db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        initialize(&db).unwrap();
        let insert = "INSERT INTO pa_pending_inbox
                      (user_id, message_id, client_msg_id, created_at_ms, body_json)
                      VALUES (?1, 'msg', 'client', 0, '{}')";
        db.execute(insert, ["account-a"]).unwrap();
        db.execute(insert, ["account-b"]).unwrap();
        assert!(db.execute(insert, ["account-a"]).is_err());
    }
}

impl super::StateDb {
    pub(crate) fn renew_pa_lease(
        &self,
        user_id: &str,
        device_id: &str,
        epoch: u64,
        now_ms: i64,
    ) -> Result<bool> {
        let updated = self.0.lock().execute(
            "UPDATE pa_state SET lease_expires_at_ms = ?5
             WHERE user_id = ?1 AND primary_device_id = ?2 AND pa_epoch = ?3
               AND lease_expires_at_ms > ?4",
            rusqlite::params![
                user_id,
                device_id,
                epoch,
                now_ms,
                now_ms.saturating_add(kode_relay_protocol::PA_LEASE_TTL_MS),
            ],
        )?;
        Ok(updated == 1)
    }

    pub(crate) fn ack_pa_inbox(
        &self,
        user_id: &str,
        device_id: &str,
        epoch: u64,
        now_ms: i64,
        message_ids: &[String],
        active_session_id: Option<&str>,
    ) -> Result<bool> {
        let mut db = self.0.lock();
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let owns_lease: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pa_state
             WHERE user_id = ?1 AND primary_device_id = ?2 AND pa_epoch = ?3
               AND lease_expires_at_ms > ?4)",
            rusqlite::params![user_id, device_id, epoch, now_ms],
            |row| row.get(0),
        )?;
        if !owns_lease {
            return Ok(false);
        }
        {
            let mut consume = tx.prepare(
                "UPDATE pa_pending_inbox SET consumed = 1
                 WHERE user_id = ?1 AND message_id = ?2
                   AND (target_device_id IS NULL OR target_device_id = ?3)",
            )?;
            for id in message_ids {
                consume.execute((user_id, id, device_id))?;
            }
        }
        if let Some(id) = active_session_id.filter(|id| id.parse::<u64>().is_ok()) {
            tx.execute(
                "UPDATE pa_state SET active_session_cursor = ?2 WHERE user_id = ?1",
                (user_id, id),
            )?;
        }
        tx.commit()?;
        crate::pa::ACK.notify_waiters();
        Ok(true)
    }

    pub(crate) fn acknowledged_pa_session(
        &self, user: &str, message: &str, device: &str, epoch: u64,
    ) -> Result<Option<String>> {
        use rusqlite::OptionalExtension;
        Ok(self.0.lock().query_row(
            "SELECT active_session_cursor FROM pa_state
             WHERE user_id = ?1 AND primary_device_id = ?3 AND pa_epoch = ?4
               AND EXISTS (SELECT 1 FROM pa_pending_inbox
                           WHERE user_id = ?1 AND message_id = ?2 AND consumed = 1)",
            (user, message, device, epoch),
            |row| row.get::<_, Option<String>>(0),
        ).optional()?.flatten())
    }

    pub(crate) fn pa_epoch(&self, user_id: &str) -> Result<u64> {
        use rusqlite::OptionalExtension;
        Ok(self
            .0
            .lock()
            .query_row(
                "SELECT pa_epoch FROM pa_state WHERE user_id = ?1",
                [user_id],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(0))
    }
}

impl super::StateDb {
    pub(crate) fn update_pa_summary(
        &self,
        user: &str,
        summary: &kode_relay_protocol::DeviceStateSummary,
        now: i64,
        eligible: bool,
    ) -> Result<Option<kode_relay_protocol::ServerFrame>> {
        use kode_relay_protocol::{GlobalPaSnapshot, ServerFrame, PA_LEASE_TTL_MS};
        use rusqlite::params;

        let mut db = self.0.lock();
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO device_summaries(user_id, id, updated_at_ms, body_json)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(user_id, id) DO UPDATE SET
                updated_at_ms = excluded.updated_at_ms, body_json = excluded.body_json",
            params![
                user,
                summary.device_id,
                now,
                serde_json::to_string(&kode_relay_protocol::DeviceStateSummary {
                    claim_primary: false,
                    ..summary.clone()
                })?
            ],
        )?;
        let expires = now.saturating_add(PA_LEASE_TTL_MS);
        let elected = eligible
            && tx.execute(
                "INSERT INTO pa_state(user_id, primary_device_id, pa_epoch, lease_expires_at_ms, active_session_cursor)
             VALUES (?1, ?2, 1, ?3, ?5)
             ON CONFLICT(user_id) DO UPDATE SET
                active_session_cursor = CASE WHEN pa_state.primary_device_id = excluded.primary_device_id
                    THEN CASE WHEN ?6 THEN excluded.active_session_cursor
                        ELSE COALESCE(excluded.active_session_cursor, pa_state.active_session_cursor) END
                    ELSE excluded.active_session_cursor END,
                primary_device_id = excluded.primary_device_id,
                pa_epoch = pa_state.pa_epoch + 1,
                lease_expires_at_ms = excluded.lease_expires_at_ms
             WHERE pa_state.lease_expires_at_ms <= ?4
                   OR (?6 AND pa_state.primary_device_id IS NOT excluded.primary_device_id)",
                params![user, summary.device_id, expires, now, summary.active_session_id.as_deref().filter(|id| id.parse::<u64>().is_ok()), summary.claim_primary],
            )? == 1;
        if eligible {
            let id = summary.active_session_id.as_deref().filter(|id| id.parse::<u64>().is_ok());
            if id.is_some() || summary.claim_primary {
                tx.execute(
                    "UPDATE pa_state SET active_session_cursor = ?4
                     WHERE user_id = ?1 AND primary_device_id = ?2 AND lease_expires_at_ms > ?3",
                    params![user, summary.device_id, now, id],
                )?;
            }
        }
        let owns_lease: bool = eligible && tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pa_state WHERE user_id = ?1
             AND primary_device_id = ?2 AND lease_expires_at_ms > ?3)",
            params![user, summary.device_id, now],
            |row| row.get(0),
        )?;
        if let Some(runtime) = summary.runtime.as_ref().filter(|_| owns_lease) {
            let saved = tx.execute(
                "INSERT INTO pa_account_state(user_id, backend_key, model, reasoning_effort)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(user_id) DO UPDATE SET backend_key = excluded.backend_key,
                    model = excluded.model, reasoning_effort = excluded.reasoning_effort,
                    runtime_pending = 0
                 WHERE runtime_pending = 0 OR runtime_revision = ?5",
                params![user, runtime.backend_key, runtime.model, runtime.reasoning_effort,
                    summary.runtime_revision],
            )?;
            if saved != 0 {
                tx.execute(
                    "UPDATE pa_state SET active_session_cursor = ?2 WHERE user_id = ?1",
                    (user, &summary.active_session_id),
                )?;
            }
        }
        let runtime_update = if owns_lease { pending_runtime(&tx, user)? } else { None };
        let grant = if elected || runtime_update.is_some() {
            let (epoch, lease_expires_at_ms) = tx.query_row(
                "SELECT pa_epoch, lease_expires_at_ms FROM pa_state WHERE user_id = ?1",
                [user],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            let mut devices = tx.prepare(
                "SELECT body_json FROM device_summaries WHERE user_id = ?1
                 ORDER BY updated_at_ms DESC, id",
            )?;
            let mut snapshot = GlobalPaSnapshot::default();
            for json in devices.query_map([user], |row| row.get::<_, String>(0))? {
                snapshot.devices.push(serde_json::from_str(&json?)?);
            }
            snapshot.trim_to_budget();
            let mut messages = tx.prepare(
                "SELECT body_json FROM pa_pending_inbox WHERE user_id = ?1 AND consumed = 0
                   AND (target_device_id IS NULL OR target_device_id = ?2)
                 ORDER BY created_at_ms, message_id LIMIT 64",
            )?;
            let mut pending_inbox = Vec::new();
            for json in messages.query_map(params![user, summary.device_id], |row| {
                row.get::<_, String>(0)
            })? {
                pending_inbox.push(serde_json::from_str(&json?)?);
            }
            Some(ServerFrame::PaLeaseGranted {
                pa_epoch: epoch,
                lease_expires_at_ms,
                snapshot,
                pending_inbox,
                runtime_update,
            })
        } else {
            None
        };
        tx.commit()?;
        Ok(grant)
    }
}

fn pending_runtime(db: &Connection, user: &str) -> Result<Option<PaRuntimeUpdate>> {
    Ok(db.query_row(
        "SELECT runtime_revision, backend_key, model, reasoning_effort FROM pa_account_state
         WHERE user_id = ?1 AND runtime_pending = 1",
        [user],
        |row| Ok(PaRuntimeUpdate {
            revision: row.get(0)?,
            config: PaRuntimeConfig {
                backend_key: row.get(1)?,
                model: row.get(2)?,
                reasoning_effort: row.get(3)?,
            },
        }),
    ).optional()?)
}

impl super::StateDb {
    pub(crate) fn pending_pa_runtime(&self, user: &str) -> Result<Option<PaRuntimeUpdate>> {
        pending_runtime(&self.0.lock(), user)
    }

    pub(crate) fn set_pa_runtime(&self, user: &str, config: PaRuntimeConfig) -> Result<PaRuntimeUpdate> {
        let mut db = self.0.lock();
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO pa_account_state(user_id, backend_key, model, reasoning_effort, runtime_revision, runtime_pending)
             VALUES (?1, ?2, ?3, ?4, ?5, 1)
             ON CONFLICT(user_id) DO UPDATE SET
                 model = CASE WHEN excluded.backend_key IS NOT NULL
                               AND excluded.backend_key IS NOT pa_account_state.backend_key
                              THEN excluded.model ELSE COALESCE(excluded.model, pa_account_state.model) END,
                 backend_key = COALESCE(excluded.backend_key, pa_account_state.backend_key),
                 reasoning_effort = CASE
                     WHEN (excluded.backend_key IS NOT NULL AND excluded.backend_key IS NOT pa_account_state.backend_key)
                       OR (excluded.model IS NOT NULL AND excluded.model IS NOT pa_account_state.model)
                     THEN excluded.reasoning_effort
                     ELSE COALESCE(excluded.reasoning_effort, pa_account_state.reasoning_effort) END,
                 runtime_revision = excluded.runtime_revision, runtime_pending = 1",
            rusqlite::params![user, config.backend_key, config.model, config.reasoning_effort,
                uuid::Uuid::new_v4().to_string()],
        )?;
        let update = pending_runtime(&tx, user)?.expect("runtime update was just stored");
        tx.commit()?;
        Ok(update)
    }
}

type PaStateRead = (
    kode_relay_protocol::PaState,
    Vec<kode_relay_protocol::DeviceStateSummary>,
    Vec<String>,
    u64,
);

impl super::StateDb {
    pub(crate) fn read_pa_state(&self, user: &str, now: i64) -> Result<PaStateRead> {
        use rusqlite::OptionalExtension;
        let db = self.0.lock();
        let mut state = db
            .query_row(
                "SELECT primary_device_id, pa_epoch, lease_expires_at_ms, active_session_cursor
             FROM pa_state WHERE user_id = ?1",
                [user],
                |row| {
                    Ok(kode_relay_protocol::PaState {
                        primary_device_id: row.get(0)?,
                        pa_epoch: row.get(1)?,
                        lease_expires_at_ms: row.get(2)?,
                        active_session_cursor: row.get(3)?,
                        ..Default::default()
                    })
                },
            )
            .optional()?
            .unwrap_or_default();
        if let Some((backend_key, model, reasoning_effort)) = db.query_row(
            "SELECT backend_key, model, reasoning_effort FROM pa_account_state WHERE user_id = ?1",
            [user],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).optional()? {
            state.backend_key = backend_key;
            state.model = model;
            state.reasoning_effort = reasoning_effort;
        }
        if state.lease_expires_at_ms <= now {
            state.primary_device_id = None;
        }
        let mut summaries =
            db.prepare("SELECT body_json FROM device_summaries WHERE user_id = ?1 ORDER BY id")?;
        let mut devices = Vec::new();
        for json in summaries.query_map([user], |row| row.get::<_, String>(0))? {
            devices.push(serde_json::from_str(&json?)?);
        }
        let mut query = db.prepare(
            "SELECT id FROM global_proposals
             WHERE user_id = ?1 AND json_extract(body_json, '$.status') = 'pending'
             ORDER BY updated_at_ms DESC, id",
        )?;
        let proposals = query
            .query_map([user], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?;
        let pending = db.query_row(
            "SELECT count(*) FROM pa_pending_inbox WHERE user_id = ?1 AND consumed = 0",
            [user],
            |row| row.get(0),
        )?;
        Ok((state, devices, proposals, pending))
    }
}

mod profile;
pub(crate) use profile::{ProfilePatch, ProfileUpdate};

impl super::StateDb {
    pub(crate) fn queue_pa_message(
        &self,
        user: &str,
        message: &kode_relay_protocol::PaInboxMessage,
        now: i64,
    ) -> Result<(kode_relay_protocol::PaInboxMessage, bool)> {
        let mut db = self.0.lock();
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO pa_pending_inbox
             (user_id, message_id, client_msg_id, target_device_id, created_at_ms, body_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(user_id, client_msg_id) DO NOTHING",
            rusqlite::params![
                user,
                message.message_id,
                message.client_msg_id,
                message.target_device_id,
                now,
                serde_json::to_string(message)?
            ],
        )?;
        let (stored, consumed): (String, bool) = tx.query_row(
            "SELECT body_json, consumed FROM pa_pending_inbox
             WHERE user_id = ?1 AND client_msg_id = ?2",
            (user, &message.client_msg_id),
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        tx.commit()?;
        Ok((serde_json::from_str(&stored)?, consumed))
    }

    pub(crate) fn list_pa_proposals(
        &self,
        user: &str,
        pending_only: bool,
    ) -> Result<Vec<kode_relay_protocol::PaGlobalProposal>> {
        let db = self.0.lock();
        let mut query = db.prepare(
            "SELECT body_json FROM global_proposals WHERE user_id = ?1
             AND (NOT ?2 OR json_extract(body_json, '$.status') = 'pending')
             ORDER BY updated_at_ms DESC, id",
        )?;
        let mut proposals = Vec::new();
        for json in query.query_map((user, pending_only), |row| row.get::<_, String>(0))? {
            proposals.push(serde_json::from_str(&json?)?);
        }
        Ok(proposals)
    }
}

impl super::StateDb {
    pub(crate) fn expire_pa_lease(&self, user: &str, id: &str, now: i64) -> Result<()> {
        self.0.lock().execute(
            "UPDATE pa_state SET lease_expires_at_ms = ?3
             WHERE user_id = ?1 AND primary_device_id = ?2 AND lease_expires_at_ms > ?3",
            (user, id, now),
        )?;
        Ok(())
    }
}

mod review;
pub(crate) use review::{ReviewAction, ReviewRequest, ReviewResult};

impl super::StateDb {
    /// Persist a bounded activity batch and isolate all records by account and
    /// authenticated device, including devices with colliding local IDs.
    pub(crate) fn upsert_pa_activity(
        &self,
        user: &str,
        device: &str,
        episodes: Vec<kode_relay_protocol::PaEpisode>,
        threads: Vec<kode_relay_protocol::PaActiveThread>,
        now: i64,
    ) -> Result<()> {
        use kode_relay_protocol::{PaPrivateScope, PaPrivateScopeKind};

        anyhow::ensure!(
            episodes.len() <= 64 && threads.len() <= 64,
            "PA activity batch too large"
        );
        let retention = now.saturating_sub(21 * 24 * 60 * 60 * 1000);
        let mut db = self.0.lock();
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut scopes = Vec::new();
        {
            let mut query =
                tx.prepare("SELECT body_json FROM pa_private_scopes WHERE user_id = ?1")?;
            for body in query.query_map([user], |row| row.get::<_, String>(0))? {
                scopes.push(serde_json::from_str::<PaPrivateScope>(&body?)?);
            }
        }
        let private_workspace = |workspace: &str| {
            scopes.iter().any(|scope| {
                scope.pa_private
                    && scope.scope_kind == PaPrivateScopeKind::Workspace
                    && (scope.scope_id == workspace
                        || std::path::Path::new(workspace).starts_with(&scope.scope_id))
            })
        };
        let mut deletions = kode_relay_protocol::PaCognitiveProfile::default();
        profile::read_episode_deletions(&tx, user, now, &mut deletions)?;
        let mut accepted = std::collections::HashMap::new();
        {
            let mut put = tx.prepare(
                "INSERT INTO pa_episodes (user_id, id, updated_at_ms, body_json)
                 VALUES (?1, ?2, ?3, ?4) ON CONFLICT(user_id, id) DO NOTHING",
            )?;
            for mut episode in episodes {
                if episode.timestamp_ms < retention
                    || episode.timestamp_ms > now.saturating_add(60_000)
                    || episode.pointer.session_id.len() > 256
                    || episode.id.len() > 1024
                    || episode.workspace.len() > 4096
                    || episode.pointer.seq_range[0] > episode.pointer.seq_range[1]
                    || private_workspace(&episode.workspace)
                    || scopes.iter().any(|scope| {
                        scope.pa_private
                            && scope.scope_kind == PaPrivateScopeKind::Session
                            && scope.scope_id == episode.pointer.session_id
                    })
                {
                    continue;
                }
                let total = std::iter::once(&episode.summary)
                    .chain(&episode.decisions)
                    .chain(&episode.signals)
                    .chain(&episode.open_loops)
                    .map(|text| text.chars().count())
                    .sum::<usize>();
                if total > 150
                    || episode.decisions.len() + episode.signals.len() + episode.open_loops.len()
                        > 32
                {
                    continue;
                }
                episode.pointer.device_id = device.to_owned();
                if deletions.episode_deleted(&episode) {
                    continue;
                }
                let id = episode.relay_id(device);
                accepted.insert(std::mem::replace(&mut episode.id, id.clone()), id);
                put.execute(rusqlite::params![
                    user,
                    episode.id,
                    episode.timestamp_ms,
                    serde_json::to_string(&episode)?
                ])?;
            }
        }
        {
            let mut put = tx.prepare(
                "INSERT INTO pa_threads (user_id, id, updated_at_ms, body_json)
                 VALUES (?1, ?2, ?3, ?4) ON CONFLICT(user_id, id) DO UPDATE SET
                    updated_at_ms = excluded.updated_at_ms, body_json = excluded.body_json
                 WHERE excluded.updated_at_ms >= pa_threads.updated_at_ms",
            )?;
            for mut thread in threads {
                if thread.id.len() > 1024
                    || thread.workspace.len() > 4096
                    || thread.summary.chars().count() > 150
                    || thread.episode_ids.len() > 64
                    || thread.updated_at_ms < retention
                    || thread.updated_at_ms > now.saturating_add(60_000)
                    || private_workspace(&thread.workspace)
                {
                    continue;
                }
                thread.episode_ids = thread
                    .episode_ids
                    .iter()
                    .filter_map(|id| accepted.get(id).cloned())
                    .collect();
                if thread.episode_ids.is_empty() {
                    continue;
                }
                thread.id = serde_json::to_string(&(device, &thread.id))?;
                put.execute(rusqlite::params![
                    user,
                    thread.id,
                    thread.updated_at_ms,
                    serde_json::to_string(&thread)?
                ])?;
            }
        }
        tx.execute(
            "DELETE FROM pa_threads WHERE user_id = ?1 AND updated_at_ms < ?2",
            (user, retention),
        )?;
        tx.execute(
            "DELETE FROM pa_episodes WHERE user_id = ?1 AND updated_at_ms < ?2",
            (user, retention),
        )?;
        tx.execute(
            "DELETE FROM pa_episode_tombstones WHERE user_id = ?1 AND deleted_at_ms < ?2",
            (user, now.saturating_sub(kode_relay_protocol::PA_EPISODE_TOMBSTONE_TTL_MS)),
        )?;
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod activity_tests {
    use super::super::StateDb;
    use kode_relay_protocol::{PaEpisode, PaEpisodePointer, PaEpisodeSource};

    #[test]
    fn activity_batches_are_idempotent_and_isolated_by_account_and_device() {
        let (db, _) = StateDb::open(std::path::Path::new(":memory:")).unwrap();
        db.0.lock()
            .execute(
                "INSERT INTO pa_private_scopes(user_id, id, updated_at_ms, body_json)
             VALUES ('a', 'secret', 0, ?1)",
                [r#"{"scope_kind":"session","scope_id":"secret","pa_private":true}"#],
            )
            .unwrap();
        let episode = |session: &str| PaEpisode {
            id: "local-id".into(),
            timestamp_ms: 10,
            workspace: "/workspace".into(),
            source: PaEpisodeSource::Session,
            summary: "Completed work".into(),
            decisions: Vec::new(),
            signals: Vec::new(),
            open_loops: Vec::new(),
            pointer: PaEpisodePointer {
                device_id: "claimed-device".into(),
                session_id: session.into(),
                seq_range: [1, 2],
            },
        };
        for device in ["desktop-a", "desktop-b", "desktop-a"] {
            db.upsert_pa_activity(
                "a",
                device,
                vec![episode("public"), episode("secret")],
                vec![],
                10,
            )
            .unwrap();
        }
        let profile = db.read_pa_profile("a").unwrap();
        assert_eq!(profile.episodes.len(), 2);
        assert!(profile
            .episodes
            .iter()
            .all(|item| item.pointer.session_id == "public"
                && item.pointer.device_id != "claimed-device"));
        assert!(db.read_pa_profile("b").unwrap().episodes.is_empty());

        let id = episode("public").relay_id("desktop-a");
        assert_eq!(db.delete_pa_episodes("a", Some(&id), 11).unwrap(), 1);
        db.upsert_pa_activity("a", "desktop-a", vec![episode("public")], vec![], 12).unwrap();
        assert_eq!(db.read_pa_profile("a").unwrap().episodes.len(), 1);

        assert_eq!(db.delete_pa_episodes("a", None, 13).unwrap(), 1);
        db.upsert_pa_activity("a", "desktop-b", vec![episode("public")], vec![], 14).unwrap();
        assert!(db.read_pa_profile("a").unwrap().episodes.is_empty());
        db.upsert_pa_activity("b", "desktop-b", vec![episode("public")], vec![], 14).unwrap();
        assert_eq!(db.read_pa_profile("b").unwrap().episodes.len(), 1);
    }
}

impl super::StateDb {
    pub(crate) fn pa_document(
        &self,
        user: &str,
        path: &str,
        update: Option<&serde_json::Value>,
    ) -> Result<Option<serde_json::Value>> {
        let db = self.0.lock();
        if let Some(value) = update {
            let mut value = value.clone();
            let base = value
                .as_object_mut()
                .unwrap()
                .remove("base_version")
                .and_then(|v| v.as_i64());
            let mut version = value["version"].as_i64().unwrap_or_default();
            if let Some(n) = base {
                version = version.max(n.saturating_add(1));
                value["version"] = version.into();
            }
            anyhow::ensure!(version > 0);
            db.execute(
                "INSERT INTO pa_documents(user_id,path,version,body) VALUES(?1,?2,?3,?4)
                ON CONFLICT(user_id,path) DO UPDATE SET version=excluded.version,body=excluded.body
                WHERE excluded.version>pa_documents.version AND (pa_documents.version=?5 OR excluded.path IN ('reflections','git'))",
                rusqlite::params![user, path, version, value.to_string(),base],
            )?;
        }
        let row = db
            .query_row(
                "SELECT body FROM pa_documents WHERE user_id=?1 AND path=?2",
                [user, path],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        Ok(row.map(|s| serde_json::from_str(&s)).transpose()?)
    }
}
