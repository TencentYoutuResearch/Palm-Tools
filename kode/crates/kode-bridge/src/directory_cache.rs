//! Historical identities are needed for alias resolution, never for liveness.
//! Keep one generation and recheck runtime leases only for live candidates.
use crate::runtime::Registry;
use serde_json::Value;
use std::sync::Arc;

#[derive(Default)]
struct Directory {
    key: (u64, u64),
    rows: Arc<Vec<Value>>,
}

impl Registry {
    fn directory_rows(&self) -> Arc<Vec<Value>> {
        static CACHE: std::sync::OnceLock<parking_lot::Mutex<Directory>> =
            std::sync::OnceLock::new();
        let cache = CACHE.get_or_init(Default::default);
        let key = (self.identity_key(), self.generation());
        {
            let current = cache.lock();
            if current.key == key && key.0 != 0 {
                return current.rows.clone();
            }
        }
        if !self.is_open() {
            return Default::default();
        }
        let rows = Arc::new(self.identity_snapshots());
        *cache.lock() = Directory {
            key,
            rows: rows.clone(),
        };
        rows
    }

    pub(crate) fn shared_identities(&self) -> Arc<Vec<Value>> {
        self.directory_rows()
    }
}
