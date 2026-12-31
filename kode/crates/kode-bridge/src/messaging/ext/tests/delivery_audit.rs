use super::*;
use crate::messaging::{
    ext::{attention, pa_audit, tasks},
    model::RegisterRequest,
    pa_home, pa_local, Address, SendRequest, Status,
};

#[tokio::test]
async fn pa_delivery_audit_mailbox_restart_and_resubmit() {
    exercise(false).await;
}

#[tokio::test]
async fn pa_delivery_audit_done_first_privacy_restart_and_return() {
    exercise(true).await;
}

async fn exercise(board_first: bool) {
    let child = if board_first {
        "board-child-9936"
    } else {
        "child"
    };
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
    for id in ["owner", child] {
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
            (child, "owner")
        } else {
            ("owner", child)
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
    h.claim(child).unwrap();
    h.settle(child, id, Status::Accepted, None).unwrap();
    pa_local::record_contact(h,&original_ctx,serde_json::from_value(json!({"dispatch_id":id,"mode":"task","bot_id":bot,"bot_name":"Reviewer","device_id":"ext-test","summary":"check","status":"in_progress","messaging_session_id":child,"updated_at_ms":0})).unwrap()).unwrap();
    let report = |hub: &Hub, key: &str, body: &str| {
        let reply = send(hub, key, body, Some(id.clone()));
        let claimed = hub.claim("owner").unwrap().pop().unwrap();
        hub.settle("owner", &reply.id, Status::Accepted, None)
            .unwrap();
        claimed
    };
    // The fresh alter_ego home enables audits; this fixture starts disabled
    // to exercise the mailbox restart path explicitly.
    pa_home::resource(h, "config", Some(&json!({"auto_audit_on_delivery":false}))).unwrap();
    assert_eq!(report(h, "off", "状态：完成").content, "状态：完成");
    pa_home::resource(h, "config", Some(&json!({"auto_audit_on_delivery":true}))).unwrap();
    assert!(h.claim("owner").unwrap().is_empty());
    for (key, body) in [("progress", "working"), ("handoff", "交接\n状态：完成")] {
        assert_eq!(report(h, key, body).content, body);
    }
    let task=tasks::upsert(h,serde_json::from_value(json!({"bot":bot,"title":"check","status":"in_progress","session":{"runtime":"dsh","session_id":child}})).unwrap()).unwrap();
    let resolve = |hub: &Hub, r: &str, v: &str, e: &str| {
        pa_audit::resolve_delivery(
            hub,
            "owner",
            &json!({"dispatch_id":id,"report_id":r,"verdict":v,"evidence":e}),
        )
    };
    if board_first {
        let status = |hub: &Hub, value: &str| {
            tasks::upsert(
                hub,
                tasks::Input {
                    id: Some(task.id.clone()),
                    status: Some(value.into()),
                    ..Default::default()
                },
            )
            .unwrap();
        };
        let cycle = |hub: &Hub| {
            status(hub, "in_progress");
            status(hub, "done");
        };
        let switch = |value: bool| {
            pa_home::resource(h, "config", Some(&json!({"auto_audit_on_delivery":value}))).unwrap();
        };
        switch(false);
        status(h, "done");
        assert!(h.store.inbox("owner").unwrap().is_empty());
        switch(true);
        let mut profile = kode_relay_protocol::PaCognitiveProfile::default();
        profile
            .private_scopes
            .push(kode_relay_protocol::PaPrivateScope {
                scope_kind: kode_relay_protocol::PaPrivateScopeKind::Session,
                scope_id: child.into(),
                pa_private: true,
            });
        let rev = h.store.document_revision("pa-local").unwrap();
        h.store
            .save_document("pa-local", rev, json!({"profile":profile}))
            .unwrap();
        cycle(h);
        assert!(h.store.inbox("owner").unwrap().is_empty());
        assert_eq!(report(h, "private", "状态：完成").content, "状态：完成");
        h.store
            .save_document("pa-local", rev + 1, json!({}))
            .unwrap();
        let privacy_guard = pa_local::INCOGNITO_TEST_LOCK.lock().await;
        pa_local::register_incognito(7993601, Some(child));
        cycle(h);
        assert!(h.store.inbox("owner").unwrap().is_empty());
        assert_eq!(report(h, "incognito", "状态：完成").content, "状态：完成");
        let _ = pa_local::close_incognito(
            axum::Extension(original_ctx.clone()),
            axum::extract::Path(7993601),
        )
        .await
        .unwrap();
        drop(privacy_guard);
        cycle(h);
        status(h, "done");
        assert_eq!(h.store.inbox("owner").unwrap().len(), 1);
        drop(original);
        drop(original_ctx);
        let ctx = crate::build_test_ctx(Default::default(), ADMIN.into());
        let reopened =
            Hub::open_with_agent_home(config, &ctx, root.path().join("agent-home")).unwrap();
        let h = &reopened;
        let notice = h.claim("owner").unwrap().pop().unwrap();
        assert!(
            notice.content.contains("尚无完成回报")
                && notice.content.contains("check output without a PR")
        );
        h.settle("owner", &notice.id, Status::Accepted, None)
            .unwrap();
        assert!(resolve(h, &notice.id, "pass", "no proof").is_err());
        resolve(h, &notice.id, "return", "missing test log and DoD evidence").unwrap();
        let request = h.claim(child).unwrap().pop().unwrap();
        assert!(request.content.contains("missing test log") && request.content.contains(id));
        assert!(h.claim(child).unwrap().is_empty());
        cycle(h);
        assert!(h.claim("owner").unwrap().is_empty());
        let revised = report(h, "revised", "状态：完成\nv2 cargo test 3 passed");
        assert!(revised.content.contains("PA delivery audit"));
        let before = attention::unread(h).unwrap()[&bot];
        resolve(h, &revised.id, "pass", "v2 cargo test 3 passed").unwrap();
        assert_eq!(attention::unread(h).unwrap()[&bot], before + 1);
        send(
            h,
            "retry",
            "状态：完成\nv2 cargo test 3 passed",
            Some(id.clone()),
        );
        assert!(h.claim("owner").unwrap().is_empty());
        return;
    }
    let first = report(h, "first", "状态：完成\nI checked it.");
    for claim in [
        "I checked it.",
        "python -c 'print(True)' stdout=True exit=0",
    ] {
        assert_eq!(
            resolve(h, &first.id, "pass", claim).unwrap_err().0,
            axum::http::StatusCode::UNPROCESSABLE_ENTITY
        );
    }
    assert!(first.content.contains("in_progress"), "{}", first.content);
    resolve(h, &first.id, "return", "missing test log").unwrap();
    assert!(h.claim(child).unwrap()[0]
        .content
        .contains("missing test log"));
    assert_eq!(
        resolve(h, &first.id, "return", "missing test log").unwrap()["reused"],
        true
    );
    assert!(h.claim(child).unwrap().is_empty());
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
    assert_eq!(
        resolve(h, &second.id, "pass", "cargo test 99 passed")
            .unwrap_err()
            .0,
        axum::http::StatusCode::UNPROCESSABLE_ENTITY
    );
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
