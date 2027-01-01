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
        let text = format!("伙伴派单 {} 到达回复截止期。请核对任务板与伙伴进度后决定下一步。", id);
        crate::messaging::ext::publish_pa_event(&hub, "pa.notification", json!({"dispatch_id": id, "reason":"deadline"}));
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
}
