use super::*;
use serde_json::{json, Value};
use std::sync::Arc;

// Keep the document shape (including empty collections and unknown fields)
// in the header. Position is independent of identity, so duplicate IDs and
// historical rows without IDs round-trip too.
fn paths(key: &str) -> &'static [&'static str] {
    match key {
        "agents" => &[
            "/profiles",
            "/bindings",
            "/desktop_ids",
            "/desktop_backends",
        ],
        "session-index" => &[
            "/native_sessions",
            "/gui/tabs",
            "/gui/endpoints",
            "/worktreeParents",
        ],
        _ => &[],
    }
}

fn records(value: &Value) -> HashMap<String, (usize, &Value)> {
    let mut rows = HashMap::new();
    if let Some(map) = value.as_object() {
        rows.extend(map.iter().map(|(k, v)| (k.clone(), (0, v))));
    } else if let Some(array) = value.as_array() {
        for (i, row) in array.iter().enumerate() {
            let id = row["session_id"]
                .as_str()
                .or_else(|| row["id"].as_str())
                .unwrap_or("");
            let mut k = format!("id:{id}");
            if id.is_empty() || rows.contains_key(&k) {
                k = format!("pos:{i}");
            }
            rows.insert(k, (i, row));
        }
    }
    rows
}

fn write(db: &Connection, key: &str, revision: u64, old: &Value, value: &mut Value) -> Result<()> {
    let mut parts = Vec::new();
    for &path in paths(key) {
        let before = records(old.pointer(path).unwrap_or(&Value::Null));
        let after = records(value.pointer(path).unwrap_or(&Value::Null));
        for id in before.keys().filter(|id| !after.contains_key(*id)) {
            db.execute(
                "DELETE FROM workbench_records WHERE doc=? AND path=? AND id=?",
                params![key, path, id],
            )?;
        }
        let mut upsert=db.prepare_cached("INSERT INTO workbench_records VALUES (?,?,?,?,?) ON CONFLICT(doc,path,id) DO UPDATE SET pos=excluded.pos,body=excluded.body")?;
        for (id, (pos, row)) in after {
            match before.get(&id) {
                Some((p, v)) if *v == row => {
                    if *p != pos {
                        db.execute(
                            "UPDATE workbench_records SET pos=? WHERE doc=? AND path=? AND id=?",
                            params![pos, key, path, id],
                        )?;
                    }
                }
                _ => {
                    upsert.execute(params![key, path, id, pos, serde_json::to_string(row)?])?;
                }
            }
        }
        if let Some(slot) = value.pointer_mut(path) {
            let empty = if slot.is_array() {
                json!([])
            } else if slot.is_object() {
                json!({})
            } else {
                continue;
            };
            parts.push((path, std::mem::replace(slot, empty)));
        }
    }
    let header = serde_json::to_string(value)?;
    for (path, part) in parts {
        *value.pointer_mut(path).unwrap() = part;
    }
    db.execute("INSERT INTO workbench_documents(key,revision,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET revision=excluded.revision,value=excluded.value",params![key,revision,header])?;
    Ok(())
}

pub(super) fn migrate(db: &mut Connection) -> Result<()> {
    let tx = db.transaction()?;
    if !tx.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_records')", [], |r| r.get::<_,bool>(0))? {
        tx.execute_batch("CREATE TABLE workbench_records(doc TEXT NOT NULL,path TEXT NOT NULL,id TEXT NOT NULL,pos INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(doc,path,id)) WITHOUT ROWID;")?;
        for key in ["session-index", "agents"] {
            if let Some((rev, body)) = tx
                .query_row(
                    "SELECT revision,value FROM workbench_documents WHERE key=?",
                    [key],
                    |r| Ok((r.get(0)?, r.get::<_, String>(1)?)),
                )
                .optional()?
            {
                write(
                    &tx,
                    key,
                    rev,
                    &Value::Null,
                    &mut serde_json::from_str(&body)?,
                )?;
            }
        }
    }
    tx.commit()?;
    Ok(())
}

impl Store {
    // Always take db before documents. No reader can observe a commit before
    // its cache publication. A failed transaction never publishes staged rows.
    fn read_locked(&self, db: &Connection, key: &str) -> Result<Arc<Value>> {
        if let Some(doc) = self.documents.lock().get(key) {
            return Ok(doc.clone());
        }
        let Some((revision, body)) = db
            .query_row(
                "SELECT revision,value FROM workbench_documents WHERE key=?",
                [key],
                |r| Ok((r.get::<_, u64>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?
        else {
            return Ok(Arc::new(json!({"revision":0,"value":null})));
        };
        let mut value: Value = serde_json::from_str(&body)?;
        if !paths(key).is_empty() {
            let mut stmt = db.prepare(
                "SELECT path,id,body FROM workbench_records WHERE doc=? ORDER BY path,pos",
            )?;
            let mut rows = stmt.query([key])?;
            while let Some(row) = rows.next()? {
                let slot = value
                    .pointer_mut(&row.get::<_, String>(0)?)
                    .context("missing record collection")?;
                let item = serde_json::from_str(&row.get::<_, String>(2)?)?;
                if let Some(items) = slot.as_array_mut() {
                    items.push(item)
                } else {
                    slot[row.get::<_, String>(1)?] = item;
                }
            }
        }
        let mut doc = json!({"revision":revision});
        doc["value"] = value;
        Ok(Arc::new(doc))
    }
    fn cache_document(&self, key: &str, doc: Arc<Value>) {
        let mut cache = self.documents.lock();
        if cache.len() >= 32 && !cache.contains_key(key) {
            cache.clear();
        }
        cache.insert(key.to_owned(), doc);
    }
    pub(crate) fn shared_document(&self, key: &str) -> Result<Arc<Value>> {
        let db = self.db.lock();
        if let Some(doc) = self.documents.lock().get(key) {
            return Ok(doc.clone());
        }
        let doc = self.read_locked(&db, key)?;
        self.cache_document(key, doc.clone());
        Ok(doc)
    }
    pub fn document(&self, key: &str) -> Result<Value> {
        Ok((*self.shared_document(key)?).clone())
    }
    pub(in crate::messaging) fn save_documents<'a>(
        &self,
        documents: impl IntoIterator<Item = (&'a str, u64, Value)>,
    ) -> Result<Vec<Value>> {
        self.save_documents_with_workspace_revision(documents, None)
    }

    pub(in crate::messaging) fn save_documents_with_workspace_revision<'a>(
        &self,
        documents: impl IntoIterator<Item = (&'a str, u64, Value)>,
        workspace_revision: Option<u64>,
    ) -> Result<Vec<Value>> {
        let documents: Vec<_> = documents.into_iter().collect();
        let lifecycle_write = documents.iter().any(|(key, _, _)| *key == super::super::session_lifecycle::DOCUMENT);
        let workspace_write = documents.iter().any(|(key, _, _)| *key == "workspaces");
        let mut db = self.db.lock();
        let tx = db.transaction()?;
        if let Some(expected) = workspace_revision {
            let revision: u64 = tx.query_row(
                "SELECT revision FROM workbench_documents WHERE key='workspaces'",
                [],
                |row| row.get(0),
            ).optional()?.unwrap_or(0);
            anyhow::ensure!(revision == expected, "configuration changed; reload before saving");
        }
        let mut saved: Vec<(&str, Value)> = Vec::new();
        for (key, expected, mut value) in documents {
            let current: u64 = tx
                .query_row(
                    "SELECT revision FROM workbench_documents WHERE key=?",
                    [key],
                    |row| row.get(0),
                )
                .optional()?
                .unwrap_or(0);
            if current != expected {
                bail!("configuration changed; reload before saving")
            }
            if lifecycle_write && key == "workspaces" {
                use super::super::session_lifecycle::archive_ids;
                let previous = self.read_locked(&tx, key)?;
                let previous = archive_ids(&previous["value"]);
                for id in archive_ids(&value).difference(&previous) {
                    anyhow::ensure!(
                        self.pending_count_locked(&tx, id)? == 0,
                        "The target session has queued input"
                    );
                }
            }
            if key == super::super::session_lifecycle::DOCUMENT && workspace_write {
                use super::super::session_lifecycle::{state_document, State};
                let previous = self.read_locked(&tx, key)?;
                let previous = state_document(&previous["value"]);
                for (id, row) in state_document(&value) {
                    if row.state() == State::Archived && !previous.get(&id).is_some_and(|row| row.state() == State::Archived) {
                        anyhow::ensure!(
                            self.pending_count_locked(&tx, &id)? == 0,
                            "The target session has queued input"
                        );
                    }
                }
            }
            let previous = if paths(key).is_empty() {
                None
            } else {
                Some(self.read_locked(&tx, key)?)
            };
            let old = saved
                .iter()
                .rev()
                .find(|(k, _)| *k == key)
                .map(|(_, v)| v)
                .or(previous.as_deref())
                .unwrap_or(&Value::Null);
            write(&tx, key, current + 1, &old["value"], &mut value)?;
            let mut doc = json!({"revision":current+1});
            doc["value"] = value;
            saved.push((key, doc));
        }
        tx.commit()?;
        for (key, doc) in &saved {
            self.cache_document(key, Arc::new(doc.clone()));
        }
        if let Some((_, doc)) = saved.iter().rev().find(|(key, _)| *key == "workspaces") {
            self.workspace_revision.send_replace(doc["revision"].as_u64().unwrap_or_default());
            self.dispatch.notify_one();
        }
        if saved.iter().any(|(key, _)| matches!(*key, "workspaces" | "session-lifecycle")) {
            self.lifecycle_wake.send_replace(());
        }
        Ok(saved.into_iter().map(|(_, doc)| doc).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrate_round_trip_and_write_only_changed_rows() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("store.sqlite");
        let db = Connection::open(&path)?;
        db.execute_batch("CREATE TABLE workbench_documents(key TEXT PRIMARY KEY, revision INTEGER NOT NULL, value TEXT NOT NULL)")?;
        let mut index = json!({"native_sessions":[{"session_id":"x"},{"session_id":"x","title":"a"},{}],"gui":{"tabs":[{"session_id":"y"}],"extra":true}});
        let mut agents = json!({"bindings":{"a":{"model":1},"b":{"model":2}},"profiles":[{"id":"p"}],"extra":[]});
        for (key, data) in [("agents", &agents), ("session-index", &index)] {
            db.execute(
                "INSERT INTO workbench_documents VALUES (?,42,?)",
                params![key, data.to_string()],
            )?;
        }
        let store = Store::init(db, "local", None)?;
        let first = store.shared_document("agents")?;
        assert!(Arc::ptr_eq(&first, &store.shared_document("agents")?));
        assert_eq!(first["value"], agents);
        assert_eq!(store.document("session-index")?["value"], index);
        assert!(store
            .save_documents([
                ("agents", 42, Value::Null),
                ("session-index", 0, Value::Null)
            ])
            .is_err());
        assert!(Arc::ptr_eq(&first, &store.shared_document("agents")?));
        store.db.lock().execute_batch("CREATE TEMP TRIGGER unchanged BEFORE UPDATE ON workbench_records WHEN OLD.body=NEW.body AND OLD.pos=NEW.pos BEGIN SELECT RAISE(ABORT,'unchanged record'); END;")?;
        agents["bindings"]["a"]["model"] = json!(3);
        agents["bindings"].as_object_mut().unwrap().remove("b");
        index["native_sessions"][1]["title"] = json!("b");
        store.save_documents([
            ("agents", 42, agents.clone()),
            ("session-index", 42, index.clone()),
        ])?;
        assert_eq!(first["value"]["bindings"]["a"]["model"], 1);
        assert_eq!(store.shared_document("agents")?["revision"], 43);
        drop(store);
        let store = Store::open(&path, "local")?;
        assert_eq!(
            store.document("agents")?,
            json!({"revision":43,"value":agents})
        );
        assert_eq!(
            store.document("session-index")?,
            json!({"revision":43,"value":index})
        );
        Ok(())
    }

    #[tokio::test]
    async fn dispatch_wake_survives_commit_before_wait() -> Result<()> {
        let store = Store::init(Connection::open_in_memory()?, "local", None)?;
        store.save_document("workspaces", 0, json!({}))?;
        tokio::time::timeout(std::time::Duration::from_secs(1), store.dispatch.notified()).await?;
        let bus = crate::BridgeBus::new();
        let mut wake = bus.session_wakes();
        bus.emit(crate::EventEnvelope::new(1, "session.created", json!({})));
        assert!(wake.has_changed()?);
        wake.changed().await?;
        Ok(())
    }
}
