//! Historical identities are needed for alias resolution, never for liveness.
//! Keep one generation and recheck runtime leases only for live candidates.
use crate::runtime::Registry;
use serde_json::{json, Value};
use std::sync::Arc;

#[derive(Default)]
struct Directory {
    key: (u64, u64),
    rows: Arc<Vec<Value>>,
    live: Arc<Vec<u64>>,
}

impl Registry {
    fn directory_rows(&self) -> (Arc<Vec<Value>>, Arc<Vec<u64>>) {
        static CACHE: std::sync::OnceLock<parking_lot::Mutex<Directory>> =
            std::sync::OnceLock::new();
        let cache = CACHE.get_or_init(Default::default);
        let key = (self.identity_key(), self.generation());
        {
            let current = cache.lock();
            if current.key == key && key.0 != 0 {
                return (current.rows.clone(), current.live.clone());
            }
        }
        if !self.is_open() {
            return Default::default();
        }
        let rows = Arc::new(self.identity_snapshots());
        let live = Arc::new(live_ids(&rows));
        *cache.lock() = Directory {
            key,
            rows: rows.clone(),
            live: live.clone(),
        };
        (rows, live)
    }

    pub(crate) fn shared_identities(&self) -> Arc<Vec<Value>> {
        self.directory_rows().0
    }

    pub(crate) fn active_publications(&self) -> Vec<Value> {
        self.directory_rows()
            .1
            .iter()
            .filter_map(|&id| {
                let dto = self.snapshot(id)?;
                if dto["status"] == "exited" {
                    return None;
                }
                Some(json!({"local_id":id,"dto":dto}))
            })
            .collect()
    }
}
fn live_ids(rows: &[Value]) -> Vec<u64> {
    rows.iter()
        .filter(|r| r["dto"]["status"] != "exited")
        .filter_map(|r| r["local_id"].as_u64())
        .collect()
}

#[test]
fn live_candidates_exclude_history() {
    assert_eq!(
        live_ids(&[
            json!({"local_id":1,"dto":{"status":"exited"}}),
            json!({"local_id":2,"dto":{"status":"idle"}})
        ]),
        vec![2]
    );
}
