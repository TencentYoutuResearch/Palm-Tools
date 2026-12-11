use parking_lot::Mutex;
use std::{collections::HashMap, convert::Infallible, hash::Hash, sync::Arc, time::{Duration, Instant}};

type Slot<V> = Arc<Mutex<Option<(Instant, Arc<V>)>>>;

/// Coalesce blocking reads per key and reuse successful results for a short time.
pub(crate) struct ScanCache<K, V> {
    entries: Mutex<HashMap<K, Slot<V>>>,
    ttl: Duration,
    capacity: usize,
}

impl<K: Eq + Hash, V> ScanCache<K, V> {
    pub(crate) fn new(ttl: Duration, capacity: usize) -> Self {
        Self { entries: Mutex::new(HashMap::new()), ttl, capacity }
    }

    pub(crate) fn get_or_init(&self, key: K, read: impl FnOnce() -> V) -> Arc<V> {
        self.get_or_try_init(key, || Ok::<_, Infallible>(read())).unwrap()
    }

    pub(crate) fn get_or_try_init<E>(&self, key: K, read: impl FnOnce() -> Result<V, E>) -> Result<Arc<V>, E> {
        let slot = {
            let mut entries = self.entries.lock();
            if let Some(slot) = entries.get(&key) {
                slot.clone()
            } else {
                if entries.len() >= self.capacity {
                    entries.retain(|_, slot| Arc::strong_count(slot) > 1);
                }
                entries.entry(key).or_default().clone()
            }
        };
        let mut cached = slot.lock();
        if let Some((at, value)) = &*cached {
            if at.elapsed() < self.ttl {
                return Ok(value.clone());
            }
        }
        let value = Arc::new(read()?);
        *cached = Some((Instant::now(), value.clone()));
        Ok(value)
    }
}
