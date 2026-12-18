//! Pending facts are files written by multiple processes. Coalesce bursts and
//! always reconcile from disk, including after a missed filesystem event.
use notify::{RecursiveMode, Watcher};
use std::{path::Path, sync::Arc, time::Duration};
use tokio::sync::Notify;

pub struct PendingWatch {
    wake: Arc<Notify>,
    watcher: Option<notify::RecommendedWatcher>,
}

impl PendingWatch {
    pub fn new(root: &Path) -> Self {
        let wake = Arc::new(Notify::new());
        let signal = wake.clone();
        let watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
            if !matches!(event,Ok(e) if e.kind.is_access()) {
                signal.notify_one();
            }
        })
        .and_then(|mut watcher| {
            watcher.watch(&root.join("vault/pending"), RecursiveMode::NonRecursive)?;
            Ok(watcher)
        })
        .ok();
        Self { wake, watcher }
    }

    pub async fn changed(&self) {
        let fallback = if self.watcher.is_some() {
            Duration::from_secs(30)
        } else {
            Duration::from_millis(1500)
        };
        tokio::select! {
            _=self.wake.notified()=>{},
            _=tokio::time::sleep(fallback)=>{}
        }
    }
}
