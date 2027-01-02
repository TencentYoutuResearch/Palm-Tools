//! Extension grants, session ownership, idempotent requests and the derived
//! event log. A separate database from messaging: extension traffic never
//! waits on the delivery store's lock.
use anyhow::{bail, Context, Result};
use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::{btree_map::Entry, BTreeMap}, path::Path};

/// Derived events kept for replay; older rows are pruned on insert.
const EVENT_RETENTION: u64 = 100_000;

pub struct Store {
    db: Mutex<Connection>,
}

pub struct Grant {
    pub extension: String,
    pub capabilities: Vec<String>,
}

pub struct Owned {
    pub extension: String,
    pub labels: Vec<String>,
    pub meta: Value,
    pub parent: Option<u64>,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct Event {
    pub seq: u64,
    pub session_id: u64,
    pub kind: String,
    pub payload: Value,
    pub ts: u64,
}

pub(super) struct BotNotification<'a> {
    pub id: String,
    pub bot: &'a str,
    pub session_id: Option<u64>,
    pub key: &'a str,
    pub title: String,
    pub body: String,
    pub severity: &'a str,
    pub created_at: u64,
}

pub(super) struct HeldNotifications {
    pub id: String,
    pub total: u64,
    pub titles: Vec<String>,
    pub warning: bool,
}

pub fn digest(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        let db = Connection::open(path)?;
        Self::init(db)
    }

    #[cfg(test)]
    pub fn memory() -> Self {
        Self::init(Connection::open_in_memory().unwrap()).unwrap()
    }

    fn init(db: Connection) -> Result<Self> {
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
            CREATE TABLE IF NOT EXISTS ext_grants(token_hash TEXT PRIMARY KEY, extension TEXT NOT NULL, capabilities TEXT NOT NULL, created INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS ext_grants_extension ON ext_grants(extension);
            CREATE TABLE IF NOT EXISTS ext_sessions(session_id INTEGER PRIMARY KEY, extension TEXT NOT NULL, labels TEXT NOT NULL, meta TEXT NOT NULL, parent INTEGER, created INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS ext_sessions_extension ON ext_sessions(extension);
            CREATE TABLE IF NOT EXISTS ext_requests(extension TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL, result TEXT, PRIMARY KEY(extension,key));
            CREATE TABLE IF NOT EXISTS ext_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, ts INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS ext_events_session ON ext_events(session_id, seq);
            CREATE TABLE IF NOT EXISTS ext_state(key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS bot_watches(id TEXT PRIMARY KEY, bot TEXT NOT NULL, spec TEXT NOT NULL, enabled INTEGER NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS bot_watch_runs(id TEXT PRIMARY KEY, watch_id TEXT NOT NULL, bot TEXT NOT NULL, status TEXT NOT NULL, trigger TEXT NOT NULL,
                session_id INTEGER, session_uuid TEXT, workspace TEXT, summary TEXT NOT NULL DEFAULT '', error TEXT, seen INTEGER NOT NULL DEFAULT 0, started INTEGER NOT NULL, finished INTEGER);
            CREATE INDEX IF NOT EXISTS bot_watch_runs_watch ON bot_watch_runs(watch_id, started);
            CREATE INDEX IF NOT EXISTS bot_watch_runs_session ON bot_watch_runs(session_id);
            CREATE TABLE IF NOT EXISTS pa_proposal_outbox (
                account TEXT NOT NULL, id TEXT NOT NULL, proposal TEXT NOT NULL,
                PRIMARY KEY(account, id)
             );
             CREATE TABLE IF NOT EXISTS bot_tasks(id TEXT PRIMARY KEY, bot TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL, status TEXT NOT NULL,
                reason TEXT NOT NULL, payload TEXT NOT NULL, session_id INTEGER, session_uuid TEXT, due INTEGER, nudged INTEGER NOT NULL, last_activity INTEGER NOT NULL,
                created INTEGER NOT NULL, updated INTEGER NOT NULL, closed INTEGER);
            CREATE INDEX IF NOT EXISTS bot_tasks_bot ON bot_tasks(bot, closed);
            CREATE INDEX IF NOT EXISTS bot_tasks_session ON bot_tasks(session_id);
            CREATE TABLE IF NOT EXISTS bot_notifications(
                id TEXT PRIMARY KEY, bot TEXT NOT NULL, session_id INTEGER, key TEXT NOT NULL,
                title TEXT NOT NULL, body TEXT NOT NULL, severity TEXT NOT NULL, created_at INTEGER NOT NULL,
                read INTEGER NOT NULL DEFAULT 0, held INTEGER NOT NULL DEFAULT 0, UNIQUE(bot, key));
            CREATE INDEX IF NOT EXISTS bot_notifications_unread ON bot_notifications(bot) WHERE read=0;
            CREATE INDEX IF NOT EXISTS bot_notifications_held ON bot_notifications(created_at) WHERE held=1;
            BEGIN IMMEDIATE;
            INSERT OR IGNORE INTO bot_notifications (id, bot, session_id, key, title, body, severity, created_at, held)
                SELECT 'bn_' || lower(hex(randomblob(16))), value->>'bot', value->>'session_id', 'legacy-held:' || key,
                    value->>'title', value->>'body', value->>'severity', unixepoch() * 1000, 1
                FROM json_each((SELECT value FROM ext_state WHERE key='held_notifications'))
                WHERE value->>'bot' IS NOT NULL AND value->>'title' IS NOT NULL
                  AND value->>'body' IS NOT NULL AND value->>'severity' IS NOT NULL
                  AND (value->>'desktop_only') IS NOT 1;
            UPDATE ext_state SET value=(
                SELECT json_group_array(json(entry.value)) FROM json_each(ext_state.value) AS entry
                WHERE (entry.value->>'desktop_only') IS 1
            ) WHERE key='held_notifications';
            DELETE FROM ext_state WHERE key='held_notifications' AND json_array_length(value)=0;
            COMMIT;",
        )?;
        Ok(Self { db: Mutex::new(db) })
    }

    pub(super) fn insert_bot_notification(&self, note: &BotNotification<'_>, held: bool) -> Result<Option<u64>> {
        let db = self.db.lock();
        let inserted = db.execute(
            "INSERT INTO bot_notifications (id, bot, session_id, key, title, body, severity, created_at, held)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9) ON CONFLICT DO NOTHING",
            params![note.id, note.bot, note.session_id, note.key, note.title, note.body, note.severity, note.created_at, held],
        )?;
        if inserted == 0 {
            return Ok(None);
        }
        Ok(Some(db.query_row("SELECT count(*) FROM bot_notifications WHERE bot=?1 AND read=0", [note.bot], |r| r.get(0))?))
    }

    pub(super) fn unread_bot_notifications(&self) -> Result<BTreeMap<String, u64>> {
        let db = self.db.lock();
        let mut stmt = db.prepare("SELECT bot, count(*) FROM bot_notifications WHERE read=0 GROUP BY bot")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub(super) fn read_bot_notifications(&self, bot: &str) -> Result<bool> {
        Ok(self.db.lock().execute("UPDATE bot_notifications SET read=1 WHERE bot=?1 AND read=0", [bot])? > 0)
    }

    pub(super) fn release_bot_notifications(&self, active_bots: &[&str]) -> Result<BTreeMap<String, HeldNotifications>> {
        let mut db = self.db.lock();
        let tx = db.transaction()?;
        let mut notes = BTreeMap::new();
        {
            let mut stmt = tx.prepare(
                "WITH ranked AS (
                    SELECT id, bot, title, count(*) OVER (PARTITION BY bot) AS total,
                           max(severity != 'success') OVER (PARTITION BY bot) AS warning,
                           row_number() OVER (PARTITION BY bot ORDER BY created_at DESC, rowid DESC) AS rank
                    FROM bot_notifications WHERE held=1 AND read=0 AND bot IN (SELECT value FROM json_each(?1))
                 )
                 SELECT id, bot, title, total, warning FROM ranked WHERE rank<=8 ORDER BY bot, rank",
            )?;
            let mut rows = stmt.query([serde_json::to_string(active_bots)?])?;
            while let Some(row) = rows.next()? {
                let digest = match notes.entry(row.get(1)?) {
                    Entry::Occupied(entry) => entry.into_mut(),
                    Entry::Vacant(entry) => entry.insert(HeldNotifications {
                        id: row.get(0)?,
                        titles: Vec::new(),
                        total: row.get(3)?,
                        warning: row.get(4)?,
                    }),
                };
                digest.titles.push(row.get(2)?);
            }
        }
        tx.execute("UPDATE bot_notifications SET held=0 WHERE held=1", [])?;
        tx.commit()?;
        Ok(notes)
    }

    /// Replace every token of `extension` with one new token.
    pub fn grant(&self, extension: &str, capabilities: &[String]) -> Result<String> {
        let token = format!(
            "kext_{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        let mut db = self.db.lock();
        let tx = db.transaction()?;
        tx.execute("DELETE FROM ext_grants WHERE extension=?1", [extension])?;
        tx.execute(
            "INSERT INTO ext_grants VALUES(?1,?2,?3,?4)",
            params![
                digest(&token),
                extension,
                serde_json::to_string(capabilities)?,
                crate::now_ms()
            ],
        )?;
        tx.commit()?;
        Ok(token)
    }

    pub fn revoke(&self, extension: &str) -> Result<()> {
        self.db
            .lock()
            .execute("DELETE FROM ext_grants WHERE extension=?1", [extension])?;
        Ok(())
    }

    pub fn principal(&self, token: &str) -> Result<Option<Grant>> {
        if !token.starts_with("kext_") {
            return Ok(None);
        }
        let row: Option<(String, String)> = self
            .db
            .lock()
            .query_row(
                "SELECT extension,capabilities FROM ext_grants WHERE token_hash=?1",
                [digest(token)],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        row.map(|(extension, capabilities)| {
            Ok(Grant {
                extension,
                capabilities: serde_json::from_str(&capabilities)?,
            })
        })
        .transpose()
    }

    pub fn own(&self, id: u64, owner: &Owned) -> Result<()> {
        self.db.lock().execute(
            "INSERT INTO ext_sessions VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(session_id) DO NOTHING",
            params![
                id,
                owner.extension,
                serde_json::to_string(&owner.labels)?,
                serde_json::to_string(&owner.meta)?,
                owner.parent,
                crate::now_ms()
            ],
        )?;
        Ok(())
    }

    pub fn owner(&self, id: u64) -> Result<Option<Owned>> {
        let row: Option<(String, String, String, Option<u64>)> = self
            .db
            .lock()
            .query_row(
                "SELECT extension,labels,meta,parent FROM ext_sessions WHERE session_id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        row.map(|(extension, labels, meta, parent)| {
            Ok(Owned {
                extension,
                labels: serde_json::from_str(&labels)?,
                meta: serde_json::from_str(&meta)?,
                parent,
            })
        })
        .transpose()
    }

    pub fn update_meta(
        &self,
        id: u64,
        labels: Option<&[String]>,
        meta: Option<&Value>,
    ) -> Result<()> {
        let db = self.db.lock();
        if let Some(labels) = labels {
            db.execute(
                "UPDATE ext_sessions SET labels=?2 WHERE session_id=?1",
                params![id, serde_json::to_string(labels)?],
            )?;
        }
        if let Some(meta) = meta {
            db.execute(
                "UPDATE ext_sessions SET meta=?2 WHERE session_id=?1",
                params![id, serde_json::to_string(meta)?],
            )?;
        }
        Ok(())
    }

    pub fn owned_by(&self, extension: &str) -> Result<Vec<(u64, Owned)>> {
        let db = self.db.lock();
        let mut stmt = db.prepare(
            "SELECT session_id,labels,meta,parent FROM ext_sessions WHERE extension=?1 ORDER BY session_id",
        )?;
        let rows = stmt.query_map([extension], |r| {
            Ok((
                r.get::<_, u64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<u64>>(3)?,
            ))
        })?;
        rows.map(|row| {
            let (id, labels, meta, parent) = row?;
            Ok((
                id,
                Owned {
                    extension: extension.into(),
                    labels: serde_json::from_str(&labels)?,
                    meta: serde_json::from_str(&meta)?,
                    parent,
                },
            ))
        })
        .collect()
    }

    /// Prior outcome of `key`: `Ok(Some(result))` when settled, `Ok(None)` when
    /// new or still in flight with the same body; an error when the key was
    /// used for a different request.
    pub fn begin_request(
        &self,
        extension: &str,
        key: &str,
        fingerprint: &str,
    ) -> Result<Option<Value>> {
        let db = self.db.lock();
        let prior: Option<(String, Option<String>)> = db
            .query_row(
                "SELECT fingerprint,result FROM ext_requests WHERE extension=?1 AND key=?2",
                params![extension, key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        match prior {
            Some((prior, _)) if prior != fingerprint => {
                bail!("idempotency_key was already used for a different request")
            }
            Some((_, Some(result))) => Ok(Some(serde_json::from_str(&result)?)),
            Some((_, None)) => Ok(None),
            None => {
                db.execute(
                    "INSERT INTO ext_requests VALUES(?1,?2,?3,NULL)",
                    params![extension, key, fingerprint],
                )?;
                Ok(None)
            }
        }
    }

    pub fn finish_request(&self, extension: &str, key: &str, result: &Value) -> Result<()> {
        self.db.lock().execute(
            "UPDATE ext_requests SET result=?3 WHERE extension=?1 AND key=?2",
            params![extension, key, serde_json::to_string(result)?],
        )?;
        Ok(())
    }

    pub fn append(&self, session_id: u64, kind: &str, payload: &Value) -> Result<Event> {
        let ts = crate::now_ms();
        let db = self.db.lock();
        db.execute(
            "INSERT INTO ext_events(session_id,kind,payload,ts) VALUES(?1,?2,?3,?4)",
            params![session_id, kind, serde_json::to_string(payload)?, ts],
        )?;
        let seq = db.last_insert_rowid() as u64;
        drop(db);
        if seq % 1000 == 0 && seq > EVENT_RETENTION {
            self.prune_before(seq - EVENT_RETENTION)?;
        }
        Ok(Event {
            seq,
            session_id,
            kind: kind.into(),
            payload: payload.clone(),
            ts,
        })
    }

    pub fn latest_seq(&self) -> u64 {
        self.db
            .lock()
            .query_row("SELECT COALESCE(MAX(seq),0) FROM ext_events", [], |r| {
                r.get(0)
            })
            .unwrap_or(0)
    }

    /// Oldest seq still retained for replay. A reconnect with `after` below
    /// this floor cannot be satisfied silently and must receive `stream.missed`.
    pub fn min_retained_seq(&self) -> u64 {
        self.db
            .lock()
            .query_row("SELECT COALESCE(MIN(seq),0) FROM ext_events", [], |r| {
                r.get(0)
            })
            .unwrap_or(0)
    }

    pub fn prune_before(&self, seq: u64) -> Result<()> {
        self.db
            .lock()
            .execute("DELETE FROM ext_events WHERE seq<=?1", [seq])?;
        Ok(())
    }

    /// Events after `after`, optionally limited to sessions owned by `owner`.
    pub fn events(
        &self,
        after: u64,
        owner: Option<&str>,
        session: Option<u64>,
        limit: usize,
    ) -> Result<Vec<Event>> {
        let db = self.db.lock();
        let mut stmt = db.prepare(
            "SELECT e.seq,e.session_id,e.kind,e.payload,e.ts FROM ext_events e
             WHERE e.seq>?1
               AND (?2 IS NULL OR e.session_id IN (SELECT session_id FROM ext_sessions WHERE extension=?2))
               AND (?3 IS NULL OR e.session_id=?3)
             ORDER BY e.seq LIMIT ?4",
        )?;
        let rows = stmt.query_map(params![after, owner, session, limit.min(1000)], |r| {
            Ok((
                r.get::<_, u64>(0)?,
                r.get::<_, u64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, u64>(4)?,
            ))
        })?;
        rows.map(|row| {
            let (seq, session_id, kind, payload, ts) = row?;
            Ok(Event {
                seq,
                session_id,
                kind,
                payload: serde_json::from_str(&payload)?,
                ts,
            })
        })
        .collect()
    }

    pub(super) fn decision_tx<T>(&self, f: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<T>) -> Result<T> {
        let mut db = self.db.lock();
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let result = f(&tx)?;
        tx.commit()?;
        Ok(result)
    }

    pub fn state(&self, key: &str) -> Result<Option<Value>> {
        let raw: Option<String> = self
            .db
            .lock()
            .query_row("SELECT value FROM ext_state WHERE key=?1", [key], |r| {
                r.get(0)
            })
            .optional()?;
        raw.map(|raw| serde_json::from_str(&raw).context("corrupt extension state"))
            .transpose()
    }

    pub fn states_with_prefix(&self, prefix: &str) -> Result<Vec<(String, Value)>> {
        let db = self.db.lock();
        let mut stmt = db.prepare("SELECT key,value FROM ext_state WHERE substr(key,1,length(?1))=?1")?;
        let rows = stmt.query_map([prefix], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        rows.map(|row| {
            let (key, raw) = row?;
            Ok((key, serde_json::from_str(&raw)?))
        })
        .collect()
    }

    pub(super) fn claim_degradation(&self, key: &str, now: u64) -> Result<bool> {
        Ok(self.db.lock().execute(
            "INSERT INTO ext_state(key,value) VALUES(?1,?2)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value
             WHERE CAST(value AS INTEGER) + 21600000 <= ?3",
            params![key, now.to_string(), now],
        )? == 1)
    }

    pub fn set_state(&self, key: &str, value: &Value) -> Result<()> {
        self.db.lock().execute(
            "INSERT INTO ext_state VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![key, serde_json::to_string(value)?],
        )?;
        Ok(())
    }

    pub fn delete_state(&self, key: &str) -> Result<()> {
        self.db
            .lock()
            .execute("DELETE FROM ext_state WHERE key=?1", [key])?;
        Ok(())
    }
}

impl Owned {
    pub fn describe(&self) -> Value {
        json!({"owner":self.extension,"labels":self.labels,"meta":self.meta,"parent":self.parent})
    }
}

/// A bot's watch: which events wake it and what it then does.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, PartialEq)]
pub struct WatchRecord {
    pub id: String,
    pub bot: String,
    pub spec: Value,
    pub enabled: bool,
    pub updated: u64,
}

#[derive(Clone, Debug, serde::Serialize, PartialEq)]
pub struct RunRecord {
    pub id: String,
    pub watch_id: String,
    pub bot: String,
    pub status: String,
    pub trigger: Value,
    pub session_id: Option<u64>,
    pub session_uuid: Option<String>,
    pub workspace: Option<String>,
    pub summary: String,
    pub error: Option<String>,
    pub seen: bool,
    pub started: u64,
    pub finished: Option<u64>,
}

const RUN_SELECT: &str = "SELECT id,watch_id,bot,status,trigger,session_id,session_uuid,workspace,summary,error,seen,started,finished FROM bot_watch_runs";

fn run_row(r: &rusqlite::Row) -> rusqlite::Result<RunRecord> {
    Ok(RunRecord {
        id: r.get(0)?,
        watch_id: r.get(1)?,
        bot: r.get(2)?,
        status: r.get(3)?,
        trigger: serde_json::from_str(&r.get::<_, String>(4)?).unwrap_or(Value::Null),
        session_id: r.get(5)?,
        session_uuid: r.get(6)?,
        workspace: r.get(7)?,
        summary: r.get(8)?,
        error: r.get(9)?,
        seen: r.get::<_, i64>(10)? != 0,
        started: r.get(11)?,
        finished: r.get(12)?,
    })
}

impl Store {
    pub fn watches(&self) -> Result<Vec<WatchRecord>> {
        let db = self.db.lock();
        let mut stmt = db.prepare("SELECT id,bot,spec,enabled,updated FROM bot_watches ORDER BY created")?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?, r.get::<_, u64>(4)?))
        })?;
        rows.map(|row| {
            let (id, bot, spec, enabled, updated) = row?;
            Ok(WatchRecord { id, bot, spec: serde_json::from_str(&spec)?, enabled: enabled != 0, updated })
        })
        .collect()
    }

    pub fn save_watch(&self, watch: &WatchRecord) -> Result<()> {
        let now = crate::now_ms();
        self.db.lock().execute(
            "INSERT INTO bot_watches VALUES(?1,?2,?3,?4,?5,?5) ON CONFLICT(id) DO UPDATE SET spec=excluded.spec,enabled=excluded.enabled,updated=excluded.updated",
            params![watch.id, watch.bot, serde_json::to_string(&watch.spec)?, watch.enabled as i64, now],
        )?;
        Ok(())
    }

    pub fn delete_watch(&self, id: &str) -> Result<bool> {
        Ok(self.db.lock().execute("DELETE FROM bot_watches WHERE id=?1", [id])? > 0)
    }

    pub fn insert_run(&self, run: &RunRecord) -> Result<()> {
        self.db.lock().execute(
            "INSERT INTO bot_watch_runs(id,watch_id,bot,status,trigger,workspace,started) VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![run.id, run.watch_id, run.bot, run.status, serde_json::to_string(&run.trigger)?, run.workspace, run.started],
        )?;
        Ok(())
    }

    pub fn run_started(&self, id: &str, session: u64, uuid: Option<&str>) -> Result<()> {
        self.db.lock().execute("UPDATE bot_watch_runs SET status='running',session_id=?2,session_uuid=?3 WHERE id=?1", params![id, session, uuid])?;
        Ok(())
    }

    pub fn finish_run(&self, id: &str, status: &str, summary: &str, error: Option<&str>) -> Result<()> {
        self.db.lock().execute(
            "UPDATE bot_watch_runs SET status=?2,summary=?3,error=?4,finished=?5 WHERE id=?1 AND finished IS NULL",
            params![id, status, summary, error, crate::now_ms()],
        )?;
        Ok(())
    }

    /// Runs of one watch share a session; the open one, else the latest.
    pub fn run_by_session(&self, session: u64) -> Result<Option<RunRecord>> {
        Ok(self
            .db
            .lock()
            .query_row(&format!("{RUN_SELECT} WHERE session_id=?1 ORDER BY finished IS NOT NULL, started DESC LIMIT 1"), [session], run_row)
            .optional()?)
    }

    /// The latest run of a watch that got a session, for the next run to continue in.
    pub fn last_session_run(&self, watch: &str) -> Result<Option<RunRecord>> {
        Ok(self
            .db
            .lock()
            .query_row(&format!("{RUN_SELECT} WHERE watch_id=?1 AND session_id IS NOT NULL ORDER BY started DESC LIMIT 1"), [watch], run_row)
            .optional()?)
    }

    pub fn runs(&self, bot: Option<&str>, limit: usize) -> Result<Vec<RunRecord>> {
        let db = self.db.lock();
        let mut stmt = db.prepare(&format!("{RUN_SELECT} WHERE (?1 IS NULL OR bot=?1) ORDER BY started DESC LIMIT ?2"))?;
        let rows = stmt.query_map(params![bot, limit as i64], run_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn open_runs(&self) -> Result<Vec<RunRecord>> {
        let db = self.db.lock();
        let mut stmt = db.prepare(&format!("{RUN_SELECT} WHERE finished IS NULL"))?;
        let rows = stmt.query_map([], run_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn runs_since(&self, watch: &str, since: u64) -> Result<u64> {
        Ok(self.db.lock().query_row("SELECT COUNT(*) FROM bot_watch_runs WHERE watch_id=?1 AND started>=?2", params![watch, since], |r| r.get(0))?)
    }

    /// The final answer of a session's latest finished turn.
    pub fn last_final_message(&self, session: u64) -> Result<Option<Value>> {
        let raw: Option<String> = self
            .db
            .lock()
            .query_row(
                "SELECT payload FROM ext_events WHERE session_id=?1 AND kind='session.turn_completed' AND json_extract(payload,'$.final_message') IS NOT NULL ORDER BY seq DESC LIMIT 1",
                [session],
                |r| r.get(0),
            )
            .optional()?;
        Ok(raw.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()).map(|p| p["final_message"].clone()).filter(|m| !m.is_null()))
    }

    pub fn set_run_status(&self, id: &str, status: &str) -> Result<()> {
        self.db.lock().execute("UPDATE bot_watch_runs SET status=?2 WHERE id=?1 AND finished IS NULL", params![id, status])?;
        Ok(())
    }

    /// The latest finished run's conclusion, carried into the next run.
    pub fn last_summary(&self, watch: &str) -> Result<Option<String>> {
        Ok(self
            .db
            .lock()
            .query_row("SELECT summary FROM bot_watch_runs WHERE watch_id=?1 AND finished IS NOT NULL AND summary<>'' ORDER BY finished DESC LIMIT 1", [watch], |r| r.get(0))
            .optional()?)
    }

    /// Finished runs nobody has looked at yet, per bot.
    pub fn unseen(&self) -> Result<Vec<(String, u64)>> {
        let db = self.db.lock();
        let mut stmt = db.prepare("SELECT bot,COUNT(*) FROM bot_watch_runs WHERE finished IS NOT NULL AND seen=0 GROUP BY bot")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Mark this bot's finished runs as seen; true when the board actually changed.
    pub fn set_activity_seen(&self, id: &str, seen: bool) -> Result<bool> {
        Ok(self.db.lock().execute(
            "UPDATE bot_watch_runs SET seen=?2 WHERE id=?1 AND finished IS NOT NULL AND seen!=?2",
            params![id, seen],
        )? == 1)
    }
    pub fn mark_runs_seen(&self, bot: &str) -> Result<bool> {
        let changed = self.db.lock().execute("UPDATE bot_watch_runs SET seen=1 WHERE bot=?1 AND finished IS NOT NULL AND seen=0", [bot])?;
        Ok(changed > 0)
    }
}

/// A bot's task. `kind` is `task`, `plan` (waits for the user to approve
/// its steps) or `outbound` (a drafted message waiting to be sent).
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, PartialEq)]
pub struct TaskRecord {
    pub id: String,
    pub bot: String,
    pub kind: String,
    pub title: String,
    pub detail: String,
    pub status: String,
    pub reason: String,
    pub payload: Value,
    pub session_id: Option<u64>,
    pub session_uuid: Option<String>,
    pub due: Option<u64>,
    pub nudged: u64,
    pub last_activity: u64,
    pub created: u64,
    pub updated: u64,
    pub closed: Option<u64>,
}

const TASK_SELECT: &str = "SELECT id,bot,kind,title,detail,status,reason,payload,session_id,session_uuid,due,nudged,last_activity,created,updated,closed FROM bot_tasks";

#[derive(serde::Serialize)]
pub(super) struct OpenTaskSummary {
    id: String,
    short_id: String,
    title: String,
    status: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    wait_reason: String,
}

fn compact_task_text(text: &str, limit: usize) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = line.chars();
    let mut preview: String = chars.by_ref().take(limit).collect();
    if chars.next().is_some() {
        preview.push_str("...");
    }
    preview
}

fn task_row(r: &rusqlite::Row) -> rusqlite::Result<TaskRecord> {
    Ok(TaskRecord {
        id: r.get(0)?,
        bot: r.get(1)?,
        kind: r.get(2)?,
        title: r.get(3)?,
        detail: r.get(4)?,
        status: r.get(5)?,
        reason: r.get(6)?,
        payload: serde_json::from_str(&r.get::<_, String>(7)?).unwrap_or(Value::Null),
        session_id: r.get(8)?,
        session_uuid: r.get(9)?,
        due: r.get(10)?,
        nudged: r.get(11)?,
        last_activity: r.get(12)?,
        created: r.get(13)?,
        updated: r.get(14)?,
        closed: r.get(15)?,
    })
}

impl Store {
    // A concurrent decision or another tick must win over an obsolete reminder.
    pub(super) fn claim_reminder(&self, task: &TaskRecord, next: u64) -> Result<bool> {
        Ok(self.db.lock().execute(
            "UPDATE bot_tasks SET nudged=?1 WHERE id=?2 AND nudged=?3 AND status=?4 AND updated=?5",
            params![next, task.id, task.nudged, task.status, task.updated],
        )? == 1)
    }

    pub fn save_task(&self, task: &TaskRecord) -> Result<()> {
        Self::write_task(&self.db.lock(), task)
    }

    pub(super) fn save_proposal_decision(&self, proposal: &TaskRecord, children: &[TaskRecord]) -> Result<()> {
        let mut db = self.db.lock();
        let tx = db.transaction()?;
        for child in children {
            Self::write_task(&tx, child)?;
        }
        Self::write_task(&tx, proposal)?;
        tx.commit()?;
        Ok(())
    }

    pub(super) fn save_approved_pa_config(
        &self,
        task: &TaskRecord,
        account: Option<&[String; 3]>,
    ) -> Result<()> {
        let mut db = self.db.lock();
        let tx = db.transaction()?;
        Self::write_task(&tx, task)?;
        if let Some(account) = account {
            Self::write_pa_outbox(&tx, account, &super::pa_proposal(task.clone()))?;
        }
        tx.commit()?;
        Ok(())
    }

    pub(super) fn save_pa_revision(
        &self,
        key: &str,
        value: &Value,
        schedules: Option<(&[WatchRecord], &[WatchRecord])>,
        outgoing: Option<(&[String; 3], &kode_relay_protocol::PaGlobalProposal)>,
    ) -> Result<()> {
        let mut db = self.db.lock();
        let tx = db.transaction()?;
        if let Some((before,after)) = schedules.filter(|(a,b)|a!=b) {
            for w in before {
                anyhow::ensure!(tx.execute("DELETE FROM bot_watches WHERE id=?1 AND bot=?2 AND updated=?3",
                    params![w.id,w.bot,w.updated])? == 1, "Schedule changed");
            }
            for w in after {
                tx.execute("INSERT INTO bot_watches VALUES(?1,?2,?3,?4,?5,?5)",
                    params![w.id,w.bot,serde_json::to_string(&w.spec)?,w.enabled,w.updated])?;
                if !before.contains(w) {
                    tx.execute("INSERT INTO ext_state VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                        params![format!("schedule:{}",w.id),crate::now_ms().to_string()])?;
                }
            }
        }
        tx.execute(
            "INSERT INTO ext_state VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![key, serde_json::to_string(value)?],
        )?;
        if let Some((account, proposal)) = outgoing {
            Self::write_pa_outbox(&tx, account, proposal)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub(super) fn queue_pa_proposal(
        &self,
        account: &[String; 3],
        proposal: &kode_relay_protocol::PaGlobalProposal,
    ) -> Result<()> {
        Self::write_pa_outbox(&self.db.lock(), account, proposal)
    }

    fn write_pa_outbox(
        db: &rusqlite::Connection,
        account: &[String; 3],
        proposal: &kode_relay_protocol::PaGlobalProposal,
    ) -> Result<()> {
        db.execute(
            "INSERT INTO pa_proposal_outbox(account, id, proposal) VALUES (?1, ?2, ?3)
             ON CONFLICT(account, id) DO NOTHING",
            params![serde_json::to_string(account)?, proposal.id, serde_json::to_string(proposal)?],
        )?;
        Ok(())
    }

    pub(super) fn pending_pa_proposals(
        &self,
        account: &[String; 3],
    ) -> Result<Vec<kode_relay_protocol::PaGlobalProposal>> {
        let db = self.db.lock();
        let mut stmt = db.prepare(
            "SELECT proposal FROM pa_proposal_outbox WHERE account=?1
             ORDER BY (json_extract(proposal, '$.category') = 'pa_revision_summary'), rowid LIMIT 16",
        )?;
        let rows = stmt.query_map([serde_json::to_string(account)?], |row| row.get::<_, String>(0))?;
        rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
    }

    pub(super) fn ack_pa_proposal(&self, account: &[String; 3], id: &str) -> Result<()> {
        self.db.lock().execute(
            "DELETE FROM pa_proposal_outbox WHERE account=?1 AND id=?2",
            params![serde_json::to_string(account)?, id],
        )?;
        Ok(())
    }

    fn write_task(db: &rusqlite::Connection, t: &TaskRecord) -> Result<()> {
        db.execute(
            "INSERT INTO bot_tasks VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16) ON CONFLICT(id) DO UPDATE SET
             kind=excluded.kind,title=excluded.title,detail=excluded.detail,status=excluded.status,reason=excluded.reason,payload=excluded.payload,
             session_id=excluded.session_id,session_uuid=excluded.session_uuid,due=excluded.due,nudged=excluded.nudged,last_activity=excluded.last_activity,
             updated=excluded.updated,closed=excluded.closed",
            params![t.id, t.bot, t.kind, t.title, t.detail, t.status, t.reason, serde_json::to_string(&t.payload)?, t.session_id, t.session_uuid, t.due, t.nudged, t.last_activity, t.created, t.updated, t.closed],
        )?;
        Ok(())
    }

    pub(super) fn decision_target(tx:&rusqlite::Transaction<'_>,id:&str)->Result<TaskRecord>{
        Ok(tx.query_row(&format!("{TASK_SELECT} WHERE id=?1"),[id],task_row)?)
    }

    pub fn task(&self, id: &str) -> Result<Option<TaskRecord>> {
        Ok(self.db.lock().query_row(&format!("{TASK_SELECT} WHERE id=?1"), [id], task_row).optional()?)
    }

    pub(super) fn open_task_summaries(&self, bot: &str) -> Result<Vec<OpenTaskSummary>> {
        let db = self.db.lock();
        let mut stmt = db.prepare_cached(
            "SELECT id,title,status,reason FROM bot_tasks
             WHERE bot=?1 AND kind='task' AND closed IS NULL AND status NOT IN ('done','cancelled')
             ORDER BY updated DESC, status, id LIMIT 12",
        )?;
        let rows = stmt.query_map([bot], |row| {
            let status: String = row.get(2)?;
            let title: String = row.get(1)?;
            let wait_reason = if matches!(status.as_str(), "waiting" | "needs_user") {
                let reason: String = row.get(3)?;
                compact_task_text(&reason, 100)
            } else {
                String::new()
            };
            let id: String = row.get(0)?;
            Ok(OpenTaskSummary {
                short_id: super::tasks::short_id(&id),
                id,
                title: compact_task_text(&title, 100),
                status,
                wait_reason,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Open tasks, and ones closed since `closed_since`, newest first.
    pub(super) fn proposal_history(&self, since: u64) -> Result<Vec<TaskRecord>> {
        let db = self.db.lock();
        let mut stmt = db.prepare(&format!(
            "{TASK_SELECT} WHERE kind='proposal' AND (created>=?1 OR updated>=?1) ORDER BY updated, id"
        ))?;
        let rows = stmt.query_map(params![since], task_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub(super) fn evaluation_tasks(&self, since: i64, until: i64) -> Result<Vec<TaskRecord>> {
        let db = self.db.lock();
        let mut stmt = db.prepare(&format!(
            "{TASK_SELECT} WHERE kind='task' AND COALESCE(closed, created) BETWEEN ?1 AND ?2
             ORDER BY COALESCE(closed, created), id",
        ))?;
        let rows = stmt.query_map(params![since, until], task_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub(super) fn scan_task_ids(&self, mut visit: impl FnMut(String, String, String, bool)) -> Result<()> {
        let db = self.db.lock();
        let mut stmt = db.prepare_cached(
            "SELECT id, bot, title, closed IS NULL AND status NOT IN ('done','cancelled')
             FROM bot_tasks ORDER BY id",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            visit(row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?);
        }
        Ok(())
    }

    pub fn tasks(&self, bot: Option<&str>, closed_since: u64) -> Result<Vec<TaskRecord>> {
        let db = self.db.lock();
        let mut stmt = db.prepare(&format!("{TASK_SELECT} WHERE (?1 IS NULL OR bot=?1) AND (closed IS NULL OR closed>=?2) ORDER BY updated DESC LIMIT 500"))?;
        // u64::MAX means open tasks only; SQLite integers are signed.
        let rows = stmt.query_map(params![bot, closed_since.min(i64::MAX as u64)], task_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub(super) fn pending_reflection_proposal_count(&self) -> Result<usize> {
        Ok(self.db.lock().query_row(
            "SELECT COUNT(*) FROM bot_tasks
             WHERE bot='pa' AND kind='proposal' AND status='needs_user'
               AND json_extract(payload, '$.proposal.category')
                   IN ('architecture_smell', 'verification_dod')",
            [],
            |row| row.get(0),
        )?)
    }

    pub(super) fn proposals(&self, pending: bool) -> Result<Vec<TaskRecord>> {
        let db = self.db.lock();
        let mut stmt = db.prepare(&format!(
            "{TASK_SELECT} WHERE kind='proposal' AND (NOT ?1 OR status='needs_user')
             ORDER BY updated DESC, id"
        ))?;
        let rows = stmt.query_map([pending], task_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub(super) fn save_task_runtime_status(&self, id: &str, session: u64, status: &Value) -> Result<()> {
        self.db.lock().execute(
            "UPDATE bot_tasks SET payload=json_set(payload, '$.runtime_status', json(?3))
             WHERE id=?1 AND session_id=?2 AND closed IS NULL",
            rusqlite::params![id, session, status.to_string()],
        )?;
        Ok(())
    }

    pub fn tasks_by_session(&self, session: u64) -> Result<Vec<TaskRecord>> {
        let db = self.db.lock();
        let mut stmt = db.prepare(&format!("{TASK_SELECT} WHERE session_id=?1 AND closed IS NULL"))?;
        let rows = stmt.query_map([session], task_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Any task still naming this session, including done/cancelled history.
    pub fn has_any_session_task(&self, session: u64) -> Result<bool> {
        Ok(self.db.lock().query_row(
            "SELECT EXISTS(SELECT 1 FROM bot_tasks WHERE session_id=?1)",
            [session],
            |row| row.get(0),
        )?)
    }

    fn session_task_matches(
        &self,
        numeric_id: Option<u64>,
        session_keys: &[String],
        closed: bool,
    ) -> Result<bool> {
        let mut conditions = Vec::new();
        let mut values = Vec::new();
        if let Some(id) = numeric_id {
            conditions.push("session_id=?".to_owned());
            values.push(rusqlite::types::Value::Integer(id as i64));
        }
        let keys: Vec<_> = session_keys
            .iter()
            .filter(|key| !key.is_empty())
            .cloned()
            .collect();
        if !keys.is_empty() {
            let placeholders = std::iter::repeat("?")
                .take(keys.len())
                .collect::<Vec<_>>()
                .join(",");
            conditions.push(format!("session_uuid IN ({placeholders})"));
            values.extend(keys.into_iter().map(rusqlite::types::Value::Text));
        }
        if conditions.is_empty() {
            return Ok(false);
        }
        let closed = if closed { "closed IS NOT NULL" } else { "closed IS NULL" };
        let sql = format!(
            "SELECT EXISTS(SELECT 1 FROM bot_tasks WHERE ({}) AND {closed})",
            conditions.join(" OR "),
        );
        Ok(self.db.lock().query_row(
            &sql,
            rusqlite::params_from_iter(values),
            |row| row.get(0),
        )?)
    }

    pub fn has_open_session_task_matching(
        &self,
        numeric_id: Option<u64>,
        session_keys: &[String],
    ) -> Result<bool> {
        self.session_task_matches(numeric_id, session_keys, false)
    }

    pub fn has_closed_session_task_matching(
        &self,
        numeric_id: Option<u64>,
        session_keys: &[String],
    ) -> Result<bool> {
        self.session_task_matches(numeric_id, session_keys, true)
    }

    pub fn has_open_session_task(&self, numeric_id: Option<u64>, session_key: &str) -> Result<bool> {
        Ok(self.db.lock().query_row(
            "SELECT EXISTS(SELECT 1 FROM bot_tasks WHERE closed IS NULL AND (session_id=?1 OR session_uuid=?2))",
            params![numeric_id, session_key], |r| r.get(0),
        )?)
    }

    pub fn delete_task(&self, id: &str) -> Result<bool> {
        Ok(self.db.lock().execute("DELETE FROM bot_tasks WHERE id=?1", [id])? > 0)
    }

    pub fn has_session_turn(&self, session: u64) -> Result<bool> {
        Ok(self.db.lock().query_row(
            "SELECT EXISTS(SELECT 1 FROM ext_events WHERE session_id=?1 AND kind IN ('session.turn_started','session.turn_completed'))",
            [session], |row| row.get(0),
        )?)
    }

    pub fn last_session_lifecycle(&self, session: u64) -> Result<Option<(String, Value)>> {
        let row: Option<(String, String)> = self.db.lock().query_row(
            "SELECT kind,payload FROM ext_events WHERE session_id=?1
             AND kind IN ('session.turn_started','session.turn_completed','session.awaiting','session.awaiting_cleared','session.exited')
             ORDER BY seq DESC LIMIT 1",
            [session], |r| Ok((r.get(0)?, r.get(1)?)),
        ).optional()?;
        row.map(|(kind, payload)| Ok((kind, serde_json::from_str(&payload)?))).transpose()
    }

    /// The newest lifecycle event of a session, with its cursor and time.
    pub fn last_lifecycle_event(&self, session: u64) -> Result<Option<Event>> {
        let row: Option<(u64, String, String, u64)> = self.db.lock().query_row(
            "SELECT seq,kind,payload,ts FROM ext_events WHERE session_id=?1
             AND kind IN ('session.turn_started','session.turn_completed','session.awaiting','session.awaiting_cleared','session.resume_failed','session.exited')
             ORDER BY seq DESC LIMIT 1",
            [session], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        ).optional()?;
        row.map(|(seq, kind, payload, ts)| Ok(Event { seq, session_id: session, kind, payload: serde_json::from_str(&payload)?, ts })).transpose()
    }

    pub fn last_resume_failure(&self, session: u64) -> Result<Option<Value>> {
        let payload: Option<String> = self.db.lock().query_row(
            "SELECT payload FROM ext_events WHERE session_id=?1 AND kind='session.resume_failed'
             ORDER BY seq DESC LIMIT 1",
            [session],
            |row| row.get(0),
        ).optional()?;
        payload.map(|payload| Ok(serde_json::from_str(&payload)?)).transpose()
    }

    /// Conversations whose latest lifecycle event is a question still open:
    /// (session, summary, since when).
    pub fn waiting_sessions(&self, since: u64) -> Result<Vec<(u64, String, u64)>> {
        let db = self.db.lock();
        let mut stmt = db.prepare(
            "SELECT e.session_id,e.payload,e.ts FROM ext_events e JOIN (
                SELECT MAX(seq) seq FROM ext_events WHERE ts>=?1 AND session_id<>0
                AND kind IN ('session.awaiting','session.awaiting_cleared','session.turn_started','session.turn_completed','session.exited') GROUP BY session_id
             ) last ON last.seq=e.seq WHERE e.kind='session.awaiting' ORDER BY e.ts",
        )?;
        let rows = stmt.query_map([since], |r| Ok((r.get::<_, u64>(0)?, r.get::<_, String>(1)?, r.get::<_, u64>(2)?)))?;
        rows.map(|row| {
            let (session, payload, ts) = row?;
            let summary = serde_json::from_str::<Value>(&payload).ok().and_then(|p| p["summary"].as_str().map(str::to_owned)).unwrap_or_default();
            Ok((session, summary, ts))
        })
        .collect()
    }

    /// Recent conversation activity, oldest first: (session, kind, payload, ts).
    pub fn activity_since(&self, since: u64, limit: usize) -> Result<Vec<(u64, String, Value, u64)>> {
        let db = self.db.lock();
        let mut stmt = db.prepare(
            "SELECT session_id,kind,payload,ts FROM ext_events WHERE ts>=?1 AND session_id<>0
             AND kind IN ('session.turn_completed','session.awaiting','session.exited') ORDER BY seq DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![since, limit as i64], |r| Ok((r.get::<_, u64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, u64>(3)?)))?;
        let mut out = rows
            .map(|row| {
                let (session, kind, payload, ts) = row?;
                Ok((session, kind, serde_json::from_str(&payload).unwrap_or(Value::Null), ts))
            })
            .collect::<Result<Vec<_>>>()?;
        out.reverse();
        Ok(out)
    }
}

#[cfg(test)]
mod notification_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn unread_read_and_event_dedup_survive_reopening_the_database() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("ext.sqlite");
        let mut note = BotNotification {
            id: "first".into(), bot: "kit", session_id: Some(42), key: "task:one",
            title: "Needs review".into(), body: "Details".into(), severity: "warning", created_at: 12,
        };
        {
            let store = Store::open(&file).unwrap();
            assert_eq!(store.insert_bot_notification(&note, false).unwrap(), Some(1));
            note.key = "task:other";
            assert_eq!(store.insert_bot_notification(&note, false).unwrap(), None, "same id");
        }
        note.id = "retry".into();
        note.key = "task:one";
        {
            let store = Store::open(&file).unwrap();
            assert_eq!(store.unread_bot_notifications().unwrap().get("kit"), Some(&1));
            assert_eq!(store.insert_bot_notification(&note, true).unwrap(), None, "same event");
            assert!(store.read_bot_notifications("kit").unwrap());
        }
        let store = Store::open(&file).unwrap();
        assert!(store.unread_bot_notifications().unwrap().is_empty());
        assert_eq!(store.insert_bot_notification(&note, false).unwrap(), None, "read is not a replay");
        assert!(!store.read_bot_notifications("kit").unwrap());
    }

    #[test]
    fn legacy_quiet_hours_backlog_is_imported_and_released_only_once() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("ext.sqlite");
        Store::open(&file).unwrap().set_state("held_notifications", &json!([
            {"bot":"kit","session_id":42,"title":"Pending","body":"Review","severity":"warning"},
            {"bot":"kit","session_id":42,"title":"Report","body":"Done","severity":"success","desktop_only":true}
        ])).unwrap();
        {
            let store = Store::open(&file).unwrap();
            assert_eq!(store.unread_bot_notifications().unwrap().get("kit"), Some(&1));
            let digests = store.release_bot_notifications(&["kit"]).unwrap();
            let digest = &digests["kit"];
            assert_eq!(digest.total, 1);
            assert_eq!(digest.titles, ["Pending"]);
        }
        let store = Store::open(&file).unwrap();
        assert_eq!(store.unread_bot_notifications().unwrap().get("kit"), Some(&1));
        assert!(store.release_bot_notifications(&["kit"]).unwrap().is_empty());
        let reports = store.state("held_notifications").unwrap().unwrap();
        assert_eq!(reports.as_array().unwrap().len(), 1);
        assert_eq!(reports[0]["title"], "Report");
    }
}

// SQLite serializes each insert with its sequence allocation, including retries.
impl Store {
    pub fn confirm_pr(&self, digest: &str) -> Result<()> {
        self.db.lock().execute(
            "INSERT INTO ext_state(key,value)
             SELECT ?1,coalesce(max(CAST(value AS INTEGER)),0)+1 FROM ext_state
             WHERE key GLOB 'pa-pr:*' ON CONFLICT(key) DO NOTHING",
            [format!("pa-pr:{digest}")],
        )?;
        Ok(())
    }

    pub fn preview_prs(&self) -> Result<Value> {
        Ok(self.db.lock().query_row(
            "SELECT count(*),coalesce(max(CAST(value AS INTEGER)),0) FROM ext_state
             WHERE key GLOB 'pa-pr:*' AND CAST(value AS INTEGER) >
             coalesce((SELECT CAST(value AS INTEGER) FROM ext_state WHERE key='pa-pr-cursor'),0)",
            [], |row| Ok(json!({"verified":row.get::<_,u64>(0)?,"through":row.get::<_,u64>(1)?})),
        )?)
    }

    pub fn ack_prs(&self, through: u64) -> Result<()> {
        self.db.lock().execute(
            "INSERT INTO ext_state(key,value) SELECT 'pa-pr-cursor',?1
             WHERE EXISTS(SELECT 1 FROM ext_state WHERE key GLOB 'pa-pr:*' AND CAST(value AS INTEGER)=?1)
             ON CONFLICT(key) DO UPDATE SET value=?1 WHERE CAST(value AS INTEGER) < ?1",
            [through],
        )?;
        Ok(())
    }
}

#[test]
fn pa_audit_confirmations_and_cursor_survive_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("ext.sqlite");
    {
        let store = Store::open(&path).unwrap();
        store.confirm_pr("a").unwrap();
        store.ack_prs(1).unwrap();
        store.confirm_pr("b").unwrap();
    }
    let store = Store::open(&path).unwrap();
    store.confirm_pr("a").unwrap();
    assert_eq!(store.preview_prs().unwrap(), json!({"verified":1,"through":2}));
    store.ack_prs(2).unwrap();
    store.ack_prs(1).unwrap();
    assert_eq!(store.preview_prs().unwrap(), json!({"verified":0,"through":0}));
}
