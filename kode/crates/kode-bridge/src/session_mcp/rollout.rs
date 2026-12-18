//! Per-session circuit breaker. A trip removes only this backend's enrollment.
//! Existing stdio clients retain their tool namespace until they are relaunched.
use kode_memory::runtime_context as runtime;
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};

#[derive(Default)]
pub(super) struct Window {
    samples: VecDeque<u64>,
    fallbacks: VecDeque<Instant>,
}

impl Window {
    fn observe(
        &mut self,
        now: Instant,
        ms: u64,
        fallback: bool,
        busy: bool,
    ) -> Option<&'static str> {
        if busy {
            return Some("sqlite_busy");
        }
        self.fallbacks
            .retain(|at| now.duration_since(*at) < Duration::from_secs(60));
        if fallback {
            self.fallbacks.push_back(now);
        }
        if self.fallbacks.len() >= 3 {
            return Some("fallback_spike");
        }
        if self.samples.len() == 100 {
            self.samples.pop_front();
        }
        self.samples.push_back(ms);
        if self.samples.len() >= 20 {
            let mut sorted = self.samples.iter().copied().collect::<Vec<_>>();
            sorted.sort_unstable();
            if sorted[(sorted.len() * 95).div_ceil(100) - 1] > 200 {
                return Some("slow_p95");
            }
        }
        None
    }

    pub(super) fn record(
        &mut self,
        backend: &str,
        elapsed: Duration,
        fallback: bool,
        result: &anyhow::Result<Value>,
    ) {
        let busy = result.as_ref().err().is_some_and(|err| {
            let text = format!("{err:#}");
            text.contains("SQLITE_BUSY") || text.contains("database is locked")
        });
        if busy {
            runtime::event("sqlite_busy", json!({}));
        }
        let Some(reason) = self.observe(Instant::now(), elapsed.as_millis() as u64, fallback, busy)
        else {
            return;
        };
        let Some(root) = runtime::runtime_dir() else {
            return;
        };
        let ok = runtime::rollback(&root, backend).is_ok();
        runtime::event("shared_services_rollback", json!({"reason":reason,"ok":ok}));
    }
}

pub(super) async fn shadow(args: Value, response: Value) {
    let matched = tokio::task::spawn_blocking(move || {
        kode_memory::mcp_server::shadow_matches(&args, &response)
    })
    .await
    .ok()
    .and_then(Result::ok);
    runtime::event("memory_shadow", json!({"matched":matched}));
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn trips_only_on_busy_spike_or_sustained_slow_calls() {
        let now = Instant::now();
        let mut w = Window::default();
        assert_eq!(w.observe(now, 1, false, true), Some("sqlite_busy"));
        for _ in 0..2 {
            assert_eq!(w.observe(now, 1, true, false), None);
        }
        let later = now + Duration::from_secs(60);
        for _ in 0..2 {
            assert_eq!(w.observe(later, 1, true, false), None);
        }
        assert_eq!(w.observe(later, 1, true, false), Some("fallback_spike"));
        let mut w = Window::default();
        for _ in 0..19 {
            assert_eq!(w.observe(now, 200, false, false), None);
        }
        assert_eq!(w.observe(now, 201, false, false), None);
        assert_eq!(w.observe(now, 201, false, false), Some("slow_p95"));
    }
}
