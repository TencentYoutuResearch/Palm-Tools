use super::*;
use crate::messaging::{
    ext::{attention, pa_audit, tasks},
    model::RegisterRequest,
    pa_home, pa_local, Address, SendRequest, Status,
};

#[tokio::test]
async fn pa_delivery_audit_mailbox_restart_and_resubmit() {
    let root = tempfile::tempdir().unwrap();
    let config = Config {
        node_id: "ext-test".into(),
        database: root.path().join("messages.sqlite"),
        peers: vec![],
    };
    let original_ctx = crate::build_test_ctx(Default::default(), ADMIN.into());
    let original = Hub::open_with_agent_home(
        config.clone(),
        &original_ctx,
        root.path().join("agent-home"),
    )
    .unwrap();
    let h = &original;
    let bot = crate::messaging::bots::change_request(
        h,
        json!({"action":"upsert","bot":{"name":"Reviewer","backend_key":"claude"}}),
    )
    .await
    .unwrap()
    .saved_id
    .unwrap();
    for id in ["owner", "child"] {
        h.store
            .register(RegisterRequest {
                session_id: id.into(),
                runtime: "dsh".into(),
                title: id.into(),
                owner_token: None,
            })
            .unwrap();
    }
    let send = |hub: &Hub, key: &str, content: &str, parent: Option<String>| {
        let (from, to) = if parent.is_some() {
            ("child", "owner")
        } else {
            ("owner", "child")
        };
        hub.send(
            from,
            SendRequest {
                source: None,
                relation: None,
                target: Address {
                    node_id: "ext-test".into(),
                    session_id: to.into(),
                },
                content: content.into(),
                title: None,
                idempotency_key: key.into(),
                in_reply_to: parent,
                interrupt: false,
                ttl_seconds: 86400,
            },
        )
        .unwrap()
    };
    let assignment = send(h, "dispatch", "check output without a PR", None);
    let id = &assignment.id;
    h.claim("child").unwrap();
    h.settle("child", id, Status::Accepted, None).unwrap();
    pa_local::record_contact(h,&original_ctx,serde_json::from_value(json!({"dispatch_id":id,"mode":"task","bot_id":bot,"bot_name":"Reviewer","device_id":"ext-test","summary":"check","status":"in_progress","messaging_session_id":"child","updated_at_ms":0})).unwrap()).unwrap();
    let report = |hub: &Hub, key: &str, body: &str| {
        let reply = send(hub, key, body, Some(id.clone()));
        let claimed = hub.claim("owner").unwrap().pop().unwrap();
        hub.settle("owner", &reply.id, Status::Accepted, None)
            .unwrap();
        claimed
    };
    assert_eq!(report(h, "off", "状态：完成").content, "状态：完成");
    pa_home::resource(h, "config", Some(&json!({"auto_audit_on_delivery":true}))).unwrap();
    assert!(h.claim("owner").unwrap().is_empty());
    for (key, body) in [("progress", "working"), ("handoff", "交接\n状态：完成")] {
        assert_eq!(report(h, key, body).content, body);
    }
    let task=tasks::upsert(h,serde_json::from_value(json!({"bot":bot,"title":"check","status":"in_progress","session":{"runtime":"dsh","session_id":"child"}})).unwrap()).unwrap();
    let first = report(h, "first", "状态：完成\nv1");
    assert!(first.content.contains("in_progress"), "{}", first.content);
    let resolve = |hub: &Hub, r: &str, v: &str, e: &str| {
        pa_audit::resolve_delivery(
            hub,
            "owner",
            &json!({"dispatch_id":id,"report_id":r,"verdict":v,"evidence":e}),
        )
    };
    resolve(h, &first.id, "return", "missing test log").unwrap();
    assert!(h.claim("child").unwrap()[0]
        .content
        .contains("missing test log"));
    assert_eq!(
        resolve(h, &first.id, "return", "missing test log").unwrap()["reused"],
        true
    );
    assert!(h.claim("child").unwrap().is_empty());
    tasks::upsert(
        h,
        tasks::Input {
            id: Some(task.id),
            status: Some("done".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(h.claim("owner").unwrap().is_empty());
    drop(original);
    drop(original_ctx);
    let ctx = crate::build_test_ctx(Default::default(), ADMIN.into());
    let reopened = Hub::open_with_agent_home(config, &ctx, root.path().join("agent-home")).unwrap();
    let h = &reopened;
    let second = report(h, "second", "Status: complete\nv2 cargo test 3 passed");
    assert!(second.content.contains("PA delivery audit"));
    assert!(resolve(h, &first.id, "pass", "stale").is_err());
    let before = attention::unread(h)
        .unwrap()
        .get(&bot)
        .copied()
        .unwrap_or_default();
    resolve(h, &second.id, "pass", "v2 cargo test 3 passed").unwrap();
    assert_eq!(attention::unread(h).unwrap()[&bot], before + 1);
    send(
        h,
        "second",
        "Status: complete\nv2 cargo test 3 passed",
        Some(id.clone()),
    );
    assert!(h.claim("owner").unwrap().is_empty());
    send(
        h,
        "different-key",
        "Status: complete\nv2 cargo test 3 passed",
        Some(id.clone()),
    );
    assert!(h.claim("owner").unwrap().is_empty());
    h.store.save_document("pa-dod", 0, json!([])).unwrap();
    assert!(report(
        h,
        "policy-change",
        "Status: complete\nv2 cargo test 3 passed"
    )
    .content
    .contains("PA delivery audit"));
    let ask = report(h, "ask", "状态：需要决定\nchoose version");
    assert!(resolve(h, &ask.id, "pass", "invalid").is_err());
    resolve(h, &ask.id, "decision", "choose version").unwrap();
    assert_eq!(attention::unread(h).unwrap()[&bot], before + 2);
    pa_home::resource(h, "config", Some(&json!({"auto_audit_on_delivery":false}))).unwrap();
    assert_eq!(
        report(h, "disabled", "状态：完成\nv3").content,
        "状态：完成\nv3"
    );
}
