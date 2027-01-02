use super::*;

pub(super) fn cancel_contact_deadline(hub: &Hub, id: &str) {
    if let Some(timer) = hub.ext.pa_deadlines.lock().remove(id) {
        timer.abort();
    }
}

pub(super) fn start_contact_deadline(hub: &Hub, ctx: &Ctx, contact: &kode_relay_protocol::PaPartnerContact) {
    if contact.mode != "task" || !active_contact(contact) {
        return;
    }
    let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
    let weak = ctx.node_hub.lock().clone();
    let id = contact.dispatch_id.clone();
    let mut timers = hub.ext.pa_deadlines.lock();
    timers.entry(id.clone()).or_insert_with(|| runtime.spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(2 * 60 * 60)).await;
        let Some(hub) = weak.upgrade() else { return };
        let _guard = CONTACT_WRITES.lock();
        hub.ext.pa_deadlines.lock().remove(&id);
        let Some(contact) = contacts(&hub).into_iter().find(|row| row.dispatch_id == id) else { return };
        if !active_contact(&contact) {
            return;
        }
        let Some(ctx) = hub.ctx.upgrade() else { return };
        let runtime_id = contact.target_session_id.as_deref().and_then(|id| id.parse::<u64>().ok());
        let dto = runtime_id.and_then(|id| ctx.runtimes.snapshot(id)).unwrap_or_default();
        let last_said = runtime_id.and_then(|id| hub.ext.store.last_final_message(id).ok().flatten())
            .and_then(|message| message["text"].as_str().map(|text| text.chars().take(600).collect::<String>()));
        let asked = runtime_id.and_then(|id| hub.ext.store.waiting_sessions(0).ok()?.into_iter()
            .find(|(session, _, _)| *session == id).map(|(_, summary, _)| summary));
        let state = json!({"status":dto["status"].as_str().unwrap_or(&contact.status),
            "asked":dto["asked"].as_u64().unwrap_or(u64::from(asked.is_some())), "asked_summary":asked,
            "running_tool":dto["running_tool"], "last_said":last_said});
        let text = format!("伙伴派单「{}」到达回复截止期。当前运行状态：{state}", contact.summary);
        crate::messaging::ext::publish_pa_event(&hub, "pa.notification", json!({
            "dispatch_id": id, "reason":"deadline", "runtime_status":state,
        }));
        wake_patrol(ctx, &hub, format!("pa-contact-deadline.{id}"), text);
    }).abort_handle());
}

pub(super) fn active_contact(contact: &kode_relay_protocol::PaPartnerContact) -> bool {
    !matches!(contact.status.as_str(), "interrupted" | "completed" | "replied" | "rejected" | "expired")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pa_contact_deadline_is_single_and_cancellable() {
        let tmp = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "deadline".into());
        let hub = Hub::open(
            crate::messaging::Config {
                node_id: "deadline".into(), database: tmp.path().join("db"), peers: vec![],
            },
            &ctx,
        ).unwrap();
        let contact = serde_json::from_value(json!({
            "dispatch_id":"dispatch-test", "mode":"task", "bot_id":"bot-test",
            "bot_name":"Test", "device_id":"deadline", "summary":"Test dispatch",
            "status":"in_progress", "updated_at_ms":0
        })).unwrap();
        start_contact_deadline(&hub, &ctx, &contact);
        let handle = hub.ext.pa_deadlines.lock()["dispatch-test"].clone();
        start_contact_deadline(&hub, &ctx, &contact);
        assert_eq!(hub.ext.pa_deadlines.lock()["dispatch-test"].id(), handle.id());
        cancel_contact_deadline(&hub, "dispatch-test");
        assert!(hub.ext.pa_deadlines.lock().is_empty());
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            while !handle.is_finished() {
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn pa_contact_deadline_reports_live_command_state() {
        let tmp = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "deadline-state".into());
        let hub = Hub::open(crate::messaging::Config {
            node_id: "deadline-state".into(), database: tmp.path().join("messages.sqlite"), peers: vec![],
        }, &ctx).unwrap();
        let publication: crate::runtime::Publication = serde_json::from_value(json!({
            "runtime":"dsh", "boot_id":"deadline-host",
            "sessions":[{"session_id":"deadline-worker","dto":{"title":"Worker","status":"busy"},
                "events":[{"key":"command-started","kind":"tool_use","payload":{
                    "id":"command", "name":"exec_command","status":"running","input":{"cmd":"cargo test --lib"}
                }}]}]
        })).unwrap();
        let session = ctx.runtimes.publish(&ctx, publication).unwrap()["sessions"][0]["id"].as_u64().unwrap();
        let (mut events, _) = ctx.bus.subscribe_with_cursor();
        let contact = serde_json::from_value(json!({
            "dispatch_id":"deadline-command","mode":"task","bot_id":"worker","bot_name":"Worker",
            "device_id":"deadline-state","summary":"Verify fixture","status":"in_progress","updated_at_ms":0,
            "target_session_id":session.to_string(),
        })).unwrap();
        record_contact(&hub, &ctx, contact).unwrap();
        tokio::task::yield_now().await;
        tokio::time::advance(std::time::Duration::from_secs(7200)).await;
        let event = tokio::time::timeout(std::time::Duration::from_secs(1), async {
            loop {
                let event = events.recv().await.unwrap();
                if event.payload["reason"] == "deadline" { break event; }
            }
        }).await.unwrap();
        let runtime = &event.payload["runtime_status"];
        assert_eq!(runtime["status"], "busy");
        assert_eq!(runtime["asked"], 0);
        assert_eq!(runtime["running_tool"]["summary"], "cargo test --lib");
        assert!(runtime.get("last_said").is_some());
    }

}
