use super::{bots, host, server, Recorded, Server, ADMIN};
use crate::messaging::{
    bots::resolve,
    ext::{proposals, tasks},
};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::sync::Arc;

fn submission(key: &str, category: &str) -> Value {
    json!({"title":"Review an improvement","proposal":{
        "category":category,"evidence":[{"kind":"test","ref":"tests/check.rs:9","summary":"Path has no coverage"}],
        "impact":"Reduce regressions","plan":[{"title":"Add focused coverage"}],"risk":"low",
        "cost":{"tokens_est":300,"duration_min":5,"needs_worktree":false},"dedup_key":key
    }})
}

async fn partner(s: &Server, permission: &str, daily_cap: u8) -> String {
    bots(
        s,
        json!({"action":"upsert","bot":{
            "name":"Proposal Partner","backend_key":"claude","permission_ceiling":permission,
            "evolution":{"charter":"Review changes","daily_attention_cap":daily_cap}
        }}),
    )
    .await["saved_id"]
        .as_str()
        .unwrap()
        .to_owned()
}

async fn action(s: &Server, id: &str, action: &str) -> reqwest::Response {
    reqwest::Client::new()
        .post(format!("{}/api/v1/messaging/workbench/bot-tasks", s.url))
        .bearer_auth(ADMIN)
        .json(&json!({"action":action,"id":id}))
        .send()
        .await
        .unwrap()
}

#[tokio::test]
async fn proposal_dedup_caps_rejections_and_pause() {
    let s = server().await;
    let id = partner(&s, "acceptEdits", 3).await;
    let (bot, _) = resolve(&s.hub, &id).unwrap();
    let mut invalid = submission("empty", "test_gap");
    invalid["proposal"]["evidence"][0]["ref"] = json!(" ");
    assert_eq!(proposals::create(&s.hub, &bot, invalid).unwrap_err().0, 400);
    for key in ["one", "two", "three"] {
        let created = proposals::create(&s.hub, &bot, submission(key, "test_gap")).unwrap();
        assert_eq!(created["task"]["status"], "needs_user");
        if key == "one" {
            assert!(proposals::create(&s.hub, &bot, submission(key, "test_gap"))
                .unwrap_err()
                .1
                .contains("dedup"));
        }
    }
    assert!(
        proposals::create(&s.hub, &bot, submission("four", "test_gap"))
            .unwrap_err()
            .1
            .contains("cap")
    );
    let rows = tasks::view(&s.hub, Some(&id)).unwrap();
    for row in rows.iter().take(2) {
        assert!(action(&s, &row.id, "ignore_demote")
            .await
            .status()
            .is_success());
    }
    let (bot, _) = resolve(&s.hub, &id).unwrap();
    let decisions = super::super::pa_decision_journal::recent(&s.hub, 10, |e|
        e.bot_id == id && e.decision_kind == "proposal_reviewed").unwrap();
    assert_eq!(decisions.len(), 2);
    assert!(decisions.iter().all(|e| e.actor == "owner" && e.user_action == "ignore_demote"));
    let config = bot.evolution.unwrap();
    assert_eq!(
        config.trust_overrides["test_gap"],
        crate::messaging::bots::TrustLevel::L1
    );
    assert_eq!(config.category_cooldown_ms["test_gap"], 172_800_000);
}

#[tokio::test]
async fn proposal_budget_pauses_before_watch_and_l3_respects_ceiling() {
    let s = server().await;
    let id = partner(&s, "plan", 8).await;
    let (bot, _) = resolve(&s.hub, &id).unwrap();
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let worker = host(s.ctx.clone(), recorded.clone());
    for key in ["first", "second", "third"] {
        let created = proposals::create(&s.hub, &bot, submission(key, "test_gap")).unwrap();
        let task = created["task_id"].as_str().unwrap();
        assert_eq!(action(&s, task, "trust_category_l3").await.status(), 400);
        if key != "first" {
            assert!(action(&s, task, "ignore_demote")
                .await
                .status()
                .is_success());
        }
    }
    assert!(proposals::check_budget(&s.hub, &bot)
        .unwrap_err()
        .1
        .contains("24 hours"));
    let (bot, _) = resolve(&s.hub, &id).unwrap();
    super::super::watches::test_evolution_filter(&s.hub, &bot).await;
    assert!(recorded.lock().creates.is_empty());
    worker.abort();
}

#[tokio::test]
async fn code_drafts_are_isolated_and_other_categories_cannot_gain_l3() {
    let s = server().await;
    let trees = s._root.path().join("worktrees");
    crate::messaging::integrations::change(&s.hub, crate::messaging::integrations::Change {
        worktree_root_dir: Some(trees.to_string_lossy().into()), ..Default::default()
    }).unwrap();
    let repo = s._root.path().join("project");
    std::fs::create_dir(&repo).unwrap();
    let git = |args: &[&str]| {
        let out = std::process::Command::new("git")
            .current_dir(&repo)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    };
    git(&["init", "-b", "main"]);
    git(&[
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "initial",
    ]);
    let initial = git(&["rev-parse", "main"]);
    let created = super::legacy_bot(
        &s,
        json!({
            "name":"Draft Fixture", "backend_key":"claude", "permission_ceiling":"acceptEdits"
        }),
        &repo,
    )
    .await;
    let (bot, _) = resolve(&s.hub, created["saved_id"].as_str().unwrap()).unwrap();
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let worker = host(s.ctx.clone(), recorded.clone());
    let created = proposals::create(&s.hub, &bot, submission("draft", "code_change")).unwrap();
    let task = created["task_id"].as_str().unwrap();
    assert_eq!(action(&s, task, "trust_category_l3").await.status(), 400);
    let response = action(&s, task, "draft_worktree").await;
    let status = response.status();
    let body: Value = response.json().await.unwrap();
    assert!(status.is_success(), "{body}");
    let draft = &body["task"]["payload"]["proposal"]["draft_ref"];
    assert_eq!(draft["merge_policy"], "mr_only");
    let draft_path = std::path::Path::new(draft["path"].as_str().unwrap())
        .canonicalize()
        .unwrap();
    let trees_root = trees.canonicalize().unwrap();
    assert!(draft_path.is_dir());
    assert!(draft_path.starts_with(&trees_root));
    assert_ne!(draft_path, trees_root);
    assert_ne!(draft_path, repo.canonicalize().unwrap());
    assert_eq!(git(&["rev-parse", "main"]), initial);
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while recorded.lock().creates.is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(recorded.lock().creates[0]["cwd"], draft["path"]);
    // The proactive path must use the same isolated draft executor without L1.
    use crate::messaging::{ext::pa_proxy, pa_home};
    pa_home::resource(&s.hub,"config",None).unwrap();
    let created=proposals::create(&s.hub,&bot,submission("proactive","test_gap")).unwrap();
    let task=created["task_id"].as_str().unwrap();
    let context=pa_proxy::context(&s.hub).unwrap();
    let request=context["requests"].as_array().unwrap().iter().find(|r|r["target_id"]==task).unwrap();
    let receipt=pa_proxy::act(&s.hub,&json!({"request_id":request["request_id"],"action":"auto_approve","basis":"alter_ego","memory_ids":[],"reason":"Focused test coverage in a draft"})).unwrap();
    assert_eq!(receipt["basis"],"alter_ego");
    let applied=s.hub.ext.store.task(task).unwrap().unwrap();
    assert_eq!(applied.payload["proposal"]["draft_ref"]["merge_policy"],"mr_only");
    assert_eq!(git(&["rev-parse","main"]),initial);
    worker.abort();
}

#[tokio::test]
async fn quiet_hours_hold_proposals_and_l3_drafts_stay_read_only() {
    use chrono::Timelike;
    let s = server().await;
    let id = partner(&s, "acceptEdits", 4).await;
    let (bot, _) = resolve(&s.hub, &id).unwrap();
    let now = chrono::Local::now();
    let start = format!("{:02}:{:02}", (now.hour() + 23) % 24, now.minute());
    let end = format!("{:02}:{:02}", (now.hour() + 1) % 24, now.minute());
    bots(
        &s,
        json!({"action":"set_quiet_hours","quiet_hours":{"start":start,"end":end}}),
    )
    .await;
    let mut feed = s.hub.ext.ui.subscribe();
    let created = proposals::create(&s.hub, &bot, submission("doc-1", "doc_update")).unwrap();
    assert_eq!(
        feed.try_recv().unwrap()["type"],
        "bot-notifications-updated"
    );
    while let Ok(event) = feed.try_recv() {
        assert_ne!(event["type"], "notify", "{event}");
    }
    let db = rusqlite::Connection::open(s._root.path().join("messages.ext.sqlite")).unwrap();
    let held: u64 = db
        .query_row(
            "SELECT count(*) FROM bot_notifications WHERE held=1 AND bot=?1",
            [&id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(held, 1);
    let task = created["task_id"].as_str().unwrap();
    assert!(action(&s, task, "trust_category_l3")
        .await
        .status()
        .is_success());
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let worker = host(s.ctx.clone(), recorded.clone());
    let created = proposals::create(&s.hub, &bot, submission("doc-2", "doc_update")).unwrap();
    assert_eq!(created["task"]["status"], "done");
    assert_eq!(
        created["task"]["payload"]["proposal"]["action_taken"],
        "l3_draft"
    );
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while recorded.lock().creates.is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(recorded.lock().creates[0]["permission_mode"], "plan");
    worker.abort();
}

#[tokio::test]
async fn pa_reflection_submits_a_reviewable_route_proposal_after_two_reworks() {
    let s = server().await;
    let bot = partner(&s, "plan", 8).await;
    bots(&s, json!({
        "action": "set_main_session", "id": bot,
        "session": {"runtime": "dsh", "session_id": "pa-reflection-parent"}
    })).await;
    s.hub.store.save_document("delegation-roles", 0, json!({"version":1,"roles":[{
        "id":"verify","name":"Verify","description":"Verify changes",
        "profileId":"builtin-claude","enabled":true
    }]})).unwrap();
    let links = json!({"links": {
        "pa-first": {"parent":"pa-reflection-parent","task_id":"task-reflection","role_key":"verify","created":1},
        "pa-second": {"parent":"pa-reflection-parent","task_id":"task-reflection","role_key":"verify","created":2},
        "pa-third": {"parent":"pa-reflection-parent","task_id":"task-reflection","role_key":"verify","created":3}
    }});
    use crate::messaging::session_tree::{link, Link, edit_links};
    link(&s.hub.store,Link { child:"pa-first",child_id:None,child_node_id:None,parent:"pa-reflection-parent",parent_id:None,kind:"subtask",title:"Verify",agent:None,model:None });
    assert!(edit_links(&s.hub.store,|rows|{rows.extend(links["links"].as_object().unwrap().clone());true}));
    crate::messaging::ext::pa_reflect_rework(&s.hub, "pa-third", 52, crate::now_ms()).unwrap();
    let listed = crate::messaging::pa_local::team_proposals(&s.ctx, true).unwrap();
    assert!(listed["proposals"].as_array().unwrap().iter()
        .any(|proposal| proposal["category"] == "delegation_route_revision"));
    let rows = crate::messaging::ext::pa_proposals(&s.hub, true).unwrap();
    let proposal = rows.iter().find(|row| row.category == "delegation_route_revision").unwrap();
    assert_eq!(proposal.status, "pending");
    assert_eq!(proposal.payload["evidence"][0]["ref"], "pa-third:52");
    assert!(crate::messaging::ext::pa_reflect_rework(&s.hub, "pa-third", 53, crate::now_ms()).is_err());
    assert_eq!(proposal.payload["config"][0]["enabled"], false);
    super::super::pa_review(&s.hub, &proposal.id, "approve_once", Some(proposal.version)).unwrap();
    assert_eq!(s.hub.store.document("delegation-roles").unwrap()["value"]["roles"][0]["enabled"], false);
}

#[tokio::test]
async fn proposals_record_baseline_and_restore_dod_snapshot() {
    let s = server().await;
    let bot = partner(&s, "plan", 8).await;
    let (bot, _) = resolve(&s.hub, &bot).unwrap();
    s.hub.store.save_document("pa-dod", 0, json!([
        {"id":"manual","task_type":"rust","rule":"Check formatting"},
        {"id":"tests","task_type":"rust","rule":"Run affected tests"}
    ])).unwrap();
    let mut args = submission("verify-tests", "verification_dod");
    args["proposal"]["config"] = json!([
        {"id":"tests","task_type":"rust","rule":"Run crate tests"}
    ]);
    let submitted = proposals::create(&s.hub, &bot, args).unwrap();
    let id = submitted["task_id"].as_str().unwrap();
    super::super::pa_review(&s.hub, id, "approve_once", None).unwrap();
    let rules = s.hub.store.document("pa-dod").unwrap();
    assert_eq!(rules["value"][0]["id"], "manual");
    assert_eq!(rules["value"][1]["rule"], "Run crate tests");
    assert_eq!(s.hub.ext.store.tasks(Some(&bot.id), 0).unwrap().len(), 1);
    let revisions = proposals::revisions(&s.hub).unwrap();
    assert_eq!(revisions.len(), 1);
    assert_eq!(revisions[0].lifecycle, kode_relay_protocol::PaRevisionLifecycle::Trial);
    assert_eq!(revisions[0].baseline_metrics.as_ref().unwrap().sample_count, 0);
    let prior = revisions[0].prior_value.as_ref().unwrap();
    assert_eq!(prior[1]["rule"], "Run affected tests");
    let reverted = proposals::revert_revision(&s.hub, id).unwrap();
    assert_eq!(reverted.lifecycle, kode_relay_protocol::PaRevisionLifecycle::Reverted);
    assert_eq!(&s.hub.store.document("pa-dod").unwrap()["value"], prior);
    assert_eq!(proposals::revert_revision(&s.hub, id).unwrap(), reverted);
}

#[tokio::test]
async fn team_proposals_apply_cooldown_and_daily_cap() {
    let s = server().await;
    let bot = partner(&s, "plan", 1).await;
    let mut args = json!({"title":"Tune partner","evolution_action":"tune_partner_config",
        "bot_id":bot,"evidence":"Repeated retries","idempotency_key":"first"});
    let first = proposals::team_propose(&s.hub, args.clone()).unwrap();
    assert_eq!(proposals::team_propose(&s.hub, args.clone()).unwrap()["task_id"], first["task_id"]);
    args["idempotency_key"] = json!("second");
    assert_eq!(proposals::team_propose(&s.hub, args.clone()).unwrap_err().0, axum::http::StatusCode::TOO_MANY_REQUESTS);
    args["dedup_key"] = json!("different");
    assert_eq!(proposals::team_propose(&s.hub, args).unwrap_err().0, axum::http::StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn proposals_evaluate_full_samples_and_offer_manual_rollback() {
    use kode_relay_protocol::PaRevisionLifecycle;
    let s = server().await;
    let now = crate::now_ms();
    let ledger = (0..5).flat_map(|index| {
        [(format!("improving-{index}"), 90), (format!("regressing-{index}"), 130)]
            .map(|(session, tokens)| json!({
                "session":session, "timestamp_ms":now, "task_type":"rust",
                "tokens":tokens, "user_turn":true, "corrected":false,
            }))
    }).collect::<Vec<_>>();
    s.hub.store.save_document("pa-local", 0, json!({"eval_ledger":ledger})).unwrap();

    for (scope, baseline_rework) in [("improving", 0.4), ("regressing", 0.0), ("expired", 0.0)] {
        for index in 0..5 {
            if scope == "expired" {
                break;
            }
            let id = format!("{scope}-{index}");
            s.hub.ext.store.save_task(&super::super::store::TaskRecord {
                id: id.clone(), bot: scope.into(), kind: "task".into(), title: id.clone(),
                detail: String::new(), status: "done".into(), reason: String::new(),
                payload: Value::Null, session_id: None, session_uuid: Some(id), due: None,
                nudged: 0, last_activity: now, created: now, updated: now, closed: Some(now),
            }).unwrap();
        }
        let created = if scope == "expired" { now - 7 * 86_400_000 } else { now - 1 };
        let record = serde_json::from_value(json!({
            "revision_id":scope,"kind":"pa-dod","version":1,"scope_key":scope,
            "lifecycle":"trial","payload":[],"prior_value":[],"created_at_ms":created,
            "baseline_metrics":{
                "sample_count":5,"rework_rate":baseline_rework,"user_correction_rate":0.0,
                "effective_tokens_per_resolved":100.0,"first_pass_approval_rate":1.0 - baseline_rework,
                "window_start_ms":0,"window_end_ms":created - 1,
            },
        })).unwrap();
        proposals::save_revision(&s.hub, &record).unwrap();
    }
    super::super::role_eval::evaluate_trial_revisions(&s.hub, now as i64).unwrap();
    super::super::role_eval::evaluate_trial_revisions(&s.hub, now as i64).unwrap();
    let revisions = proposals::revisions(&s.hub).unwrap();
    let improved = revisions.iter().find(|item| item.revision_id == "improving").unwrap();
    assert_eq!(improved.lifecycle, PaRevisionLifecycle::Validated);
    assert_eq!(improved.observed_metrics.as_ref().unwrap().sample_count, 5);
    let regressed = revisions.iter().find(|item| item.revision_id == "regressing").unwrap();
    assert_eq!(regressed.lifecycle, PaRevisionLifecycle::Trial);
    let expired = revisions.iter().find(|item| item.revision_id == "expired").unwrap();
    assert_eq!(expired.observed_metrics.as_ref().unwrap().sample_count, 0);
    let cards = super::super::pa_proposals(&s.hub, true).unwrap();
    let [card] = cards.as_slice() else { panic!("expected one recovery proposal: {cards:?}") };
    assert_eq!(card.category, "evolution_revert_or_tune");
    assert_eq!(card.payload["revision_id"], "regressing");
    assert_eq!(card.payload["evidence"]["observed_metrics"]["effective_tokens_per_resolved"], 130.0);
}

#[test]
fn proposals_outbox_retains_unacknowledged_rows_across_reopen() {
    use super::super::store::Store;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("queue.db");
    let account = ["relay".into(), "issuer".into(), "user".into()];
    let other = ["relay".into(), "issuer".into(), "other".into()];
    let proposal = kode_relay_protocol::PaGlobalProposal {
        id: "task-test".into(), category: "verification_dod".into(), status: "done".into(),
        version: 1, target_device_id: None, evidence: String::new(), payload: Value::Null,
    };
    let store = Store::open(&path).unwrap();
    store.queue_pa_proposal(&account, &proposal).unwrap();
    drop(store);
    let store = Store::open(&path).unwrap();
    store.queue_pa_proposal(&account, &proposal).unwrap();
    assert!(store.pending_pa_proposals(&other).unwrap().is_empty());
    assert_eq!(store.pending_pa_proposals(&account).unwrap().len(), 1);
    assert_eq!(store.pending_pa_proposals(&account).unwrap()[0].id, proposal.id);
    store.ack_pa_proposal(&account, &proposal.id).unwrap();
    assert!(store.pending_pa_proposals(&account).unwrap().is_empty());
}

#[tokio::test]
async fn proposals_sync_after_relay_reconnect() {
    use kode_relay::{build_router, identity::StaticVerifier, RelayState, RelayTimings};
    let s = server().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let config = s._root.path().join("cloud.json");
    std::fs::write(&config, json!({
        "installation_id":"ext-test", "active_backend_id":"pa-relay",
        "backends":[{
            "id":"pa-relay", "name":"PA relay", "server_url":url, "kind":"account_relay",
            "account":{"issuer":"https://id.example.com", "user_id":"pa-user",
                "access_token":"pa-token", "refresh_token":"r", "expires_at":crate::now_ms() + 3_600_000}
        }]
    }).to_string()).unwrap();
    let manager = crate::cloud_sync::CloudSyncManager::isolated_for_test(s.ctx.clone(), config);
    let account = crate::cloud_sync::CloudSyncManager::pa_profile_account(&s.ctx).unwrap();
    let bot = partner(&s, "plan", 8).await;
    let (bot, _) = resolve(&s.hub, &bot).unwrap();
    let mut args = submission("reconnect", "verification_dod");
    args["proposal"]["config"] = json!([{"id":"offline","task_type":"rust","rule":"Verify changes"}]);
    let submitted = proposals::create(&s.hub, &bot, args).unwrap();
    let id = submitted["task_id"].as_str().unwrap();
    super::super::pa_review(&s.hub, id, "approve_once", None).unwrap();
    assert_eq!(s.hub.store.document("pa-dod").unwrap()["value"][0]["id"], "offline");
    super::super::flush_pa_proposals(&s.ctx).await;
    assert_eq!(s.hub.ext.store.pending_pa_proposals(&account).unwrap().len(), 2);

    let relay = RelayState::new(StaticVerifier::new([("pa-token".into(), "pa-user".into())]),
        RelayTimings::default()).with_state_db(s._root.path().join("relay.db")).unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, build_router(relay)).await.unwrap() });
    let mut args = submission("pending-relay-dod", "verification_dod");
    args["proposal"]["config"] = json!([{"id":"relay-pending","task_type":"rust","rule":"Record verification output"}]);
    let pending = proposals::create(&s.hub, &bot, args).unwrap();
    let pending_id = pending["task_id"].as_str().unwrap();
    assert!(!pending_id.starts_with("task-pa-"));
    manager.start_saved();
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while !s.hub.ext.store.pending_pa_proposals(&account).unwrap().is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }).await.unwrap();
    let proposals: Value = reqwest::Client::new().get(format!("{url}/api/v1/pa/proposals?status=all"))
        .bearer_auth("pa-token").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(proposals["proposals"].as_array().unwrap().iter().filter(|row| row["id"] == id).count(), 1);
    let http = reqwest::Client::new();
    let listed = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let result: Value = http.get(format!("{url}/api/v1/pa/proposals?status=pending"))
                .bearer_auth("pa-token").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
            if let Some(row) = result["proposals"].as_array().unwrap().iter().find(|row| row["id"] == pending_id) {
                break row.clone();
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }).await.unwrap();
    assert_eq!(listed["category"], "verification_dod");
    let review = |version| http.post(format!("{url}/api/v1/pa/proposals/{pending_id}/review"))
        .bearer_auth("pa-token").json(&json!({"action":"approve_once","expected_version":version})).send();
    let version = listed["version"].as_i64().unwrap();
    assert_eq!(review(version - 1).await.unwrap().status(), 409);
    review(version).await.unwrap().error_for_status().unwrap();
    assert_eq!(s.hub.ext.store.task(pending_id).unwrap().unwrap().status, "done");
    server.abort();
}

#[tokio::test]
async fn proposals_capture_tune_snapshot_before_applying() {
    let s = server().await;
    let bot_id = partner(&s, "plan", 8).await;
    let (before, _) = resolve(&s.hub, &bot_id).unwrap();
    let proposal = proposals::team_propose(&s.hub, json!({
        "title":"Tune partner", "evolution_action":"tune_partner_config",
        "bot_id":bot_id, "evidence":"Too many retries", "idempotency_key":"tune-snapshot",
        "model":"trial-model", "tagline":"Trial reviewer", "reasoning_effort":"high",
        "persona":"Review only", "permission_ceiling":"bypassPermissions",
    })).unwrap();
    let id = proposal["task_id"].as_str().unwrap();
    super::super::pa_review(&s.hub, id, "approve_once", None).unwrap();
    let trial = resolve(&s.hub, &bot_id).unwrap().0;
    assert_eq!(trial.model.as_deref(), Some("trial-model"));
    assert_eq!(trial.reasoning_effort.as_deref(), Some("high"));
    assert!(trial.persona.contains("<!-- kode:bot-persona:start -->"));
    assert_eq!(proposal["task"]["payload"]["proposal"]["risk"],"high");
    let revisions = proposals::revisions(&s.hub).unwrap();
    assert_eq!(revisions[0].prior_value, Some(json!({
        "persona":before.persona, "permission_ceiling":before.permission_ceiling, "reasoning_effort":before.reasoning_effort,
        "model":before.model, "backend_key":before.backend_key, "tagline":before.tagline,
    })));
    assert!(revisions[0].baseline_metrics.is_some());
    proposals::revert_revision(&s.hub, id).unwrap();
    let (restored, _) = resolve(&s.hub, &bot_id).unwrap();
    assert_eq!(restored.persona, before.persona);
    assert_eq!(restored.permission_ceiling, before.permission_ceiling);
    assert_eq!(restored.reasoning_effort, before.reasoning_effort);
    assert_eq!(restored.model, before.model);
    assert_eq!(restored.backend_key, before.backend_key);
    assert_eq!(restored.tagline, before.tagline);
}

#[tokio::test]
async fn proactive_partner_chat_and_optionless_task_resume_without_policy() {
    use crate::messaging::{ext::pa_proxy, pa_home};
    let s = server().await;
    let h=&s.hub;
    pa_home::resource(h,"config",None).unwrap();
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let worker = host(s.ctx.clone(), recorded.clone());
    let bot=partner(&s,"default",5).await;
    super::publish_as(&s.ctx,"gui:main","claude","idle",json!([]));
    bots(&s,json!({"action":"set_main_session","id":bot,"session":{"runtime":"gui","session_id":"gui:main"}})).await;
    let session=s.ctx.runtimes.find("gui","gui:main").unwrap();
    let mut turns=pa_proxy::ChatTurns::default();
    let ask=json!({"role":"assistant","text":"请确认是否增加小屏布局测试？"});
    turns.observe(h,session,"message",&ask,1);
    turns.observe(h,session,"session.turn_finished",&json!({}),2);
    let decide=|id:&str|{
        let context=pa_proxy::context(h).unwrap();
        let request=context["requests"].as_array().unwrap().iter().find(|r|r["target_id"]==id).unwrap();
        let args=json!({"request_id":request["request_id"],"basis":"alter_ego","memory_ids":[],"action":"resume","answer":"Add narrow viewport coverage","reason":"Follow existing layout tests"});
        let receipt=pa_proxy::act(h,&args).unwrap();
        assert_eq!(receipt["basis"],"alter_ego");
        assert!(pa_proxy::act(h,&args).is_err());
    };
    let chat=h.ext.store.tasks(Some(&bot),0).unwrap().into_iter().find(|t|t.payload["kind"]=="partner_chat_ask").unwrap();
    decide(&chat.id);
    assert_eq!(h.ext.store.task(&chat.id).unwrap().unwrap().status,"done");
    turns.observe(h,session,"message",&json!({"role":"user","text":"[PA alter_ego] go"}),3);
    turns.observe(h,session,"message",&ask,4);
    turns.observe(h,session,"session.turn_finished",&json!({}),5);
    assert_eq!(h.ext.store.tasks(Some(&bot),0).unwrap().len(),1);
    let task=tasks::upsert(h,serde_json::from_value(json!({"bot":bot,"title":"Choose viewport coverage","status":"needs_user","reason":"Confirm scope"})).unwrap()).unwrap();
    decide(&task.id);
    assert_eq!(h.ext.store.task(&task.id).unwrap().unwrap().status,"in_progress");
    worker.abort();
}

#[tokio::test]
async fn delegation_tuning_auto_applies_partner_changes_and_restores_both_scopes() {
    for scope in ["bot", "global"] {
        let s = server().await;
        let h = &s.hub;
        let bot = partner(&s, "default", 8).await;
        let original = json!({"version":1,"roles":[{
            "id":"verify","name":"Verify","description":"Verify changes",
            "profileId":"builtin-claude","enabled":true
        }]});
        h.store
            .save_document("delegation-roles", 0, original.clone())
            .unwrap();
        let agents = h.store.document("agents").unwrap();
        h.store
            .save_document(
                "agents",
                agents["revision"].as_u64().unwrap_or_default(),
                json!({"profiles":[{"id":"test-engine","name":"Test Engine"}]}),
            )
            .unwrap();
        let record = |phase: &str, time: u64, rejected: bool| {
            let mut links = json!({});
            for n in 0..5 {
                let id = format!("{phase}-{n}");
                h.ext
                    .store
                    .save_task(&super::super::store::TaskRecord {
                        id: id.clone(),
                        bot: bot.clone(),
                        kind: "task".into(),
                        title: id.clone(),
                        detail: String::new(),
                        status: "done".into(),
                        reason: String::new(),
                        payload: json!({"pa_review_rejected":rejected}),
                        session_id: None,
                        session_uuid: Some(id.clone()),
                        due: None,
                        nudged: 0,
                        last_activity: time,
                        created: time,
                        updated: time,
                        closed: Some(time),
                    })
                    .unwrap();
                links[&id] = json!({"task_id":id,"role_key":"verify","created":time});
            }
            let key = crate::messaging::session_tree::DOCUMENT;
            let rev = h.store.document(key).unwrap()["revision"]
                .as_u64()
                .unwrap_or_default();
            h.store
                .save_document(key, rev, json!({"links":links}))
                .unwrap();
        };
        record("before", crate::now_ms() - 1000, false);
        let mut args = json!({"evolution_action":"tune_delegation_role","scope":scope,
            "role_id":"Verify","agent":"ghost","model":"m","reasoning_effort":"high",
            "idempotency_key":"route-test","title":"Tune verifier","evidence":"Repeated timeouts"});
        if scope == "bot" {
            args["bot_id"] = json!(bot);
        }
        assert!(proposals::team_propose(h, args.clone()).is_err());
        args["agent"] = json!("test-engine");
        let proposal = proposals::team_propose(h, args).unwrap();
        let id = proposal["task_id"].as_str().unwrap();
        let current = || h.store.document("delegation-roles").unwrap()["value"].clone();
        let delegation = || resolve(h, &bot).unwrap().0.delegation;
        if scope == "bot" {
            assert_eq!(proposal["task"]["status"], "done");
            assert_eq!(proposal["task"]["payload"]["proposal"]["action_taken"], "auto_applied");
            let revision = proposals::revisions(h).unwrap().into_iter()
                .find(|row| row.revision_id == id).unwrap();
            assert_eq!(revision.kind, "partner_delegation");
            assert!(revision.prior_value.unwrap_or_default().is_null());
            assert_eq!(revision.payload["target_bot_id"], bot);
            assert_eq!(revision.payload["reason"], "Repeated timeouts");
            assert_eq!(revision.payload["delegation"], json!(delegation()));
            assert_eq!(revision.payload["delegation"]["roles"][0]["profileId"], "test-engine");
            proposals::revert_revision(h, id).unwrap();
            assert!(delegation().is_none());
            assert_eq!(current(), original);
            continue;
        }
        let pending = h.ext.store.proposals(true).unwrap();
        assert!(super::super::pa_proxy::proactive::has_pending_tuning(&pending,"role","verify"));
        assert!(!super::super::pa_proxy::proactive::has_pending_tuning(&pending,"role","other"));
        assert!(proposals::apply_review(h, id, proposals::Review::Approve, None, true).is_err());
        super::super::pa_review(h, id, "approve_once", None).unwrap();
        let applied = current();
        assert_eq!(applied["roles"][0]["profileId"], "test-engine");
        assert_eq!(applied["roles"][0]["reasoningEffort"], "high");
        let now = crate::now_ms();
        record("after", now, true);
        for _ in 0..2 {
            super::super::role_eval::evaluate_trial_revisions(h, now as i64).unwrap();
        }
        let cards = super::super::pa_proposals(h, true).unwrap();
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].category, "evolution_revert_or_tune");
        super::super::pa_review(h, &cards[0].id, "approve_once", None).unwrap();
        assert_eq!(current(), original);
        assert!(delegation().is_none());
    }
}

#[tokio::test]
async fn degradation_claim_has_six_hour_cooldown() {
    let s = server().await;
    let store = &s.hub.ext.store;
    assert!(store.claim_degradation("route", 100).unwrap());
    assert!(!store.claim_degradation("route", 21_600_099).unwrap());
    assert!(store.claim_degradation("route", 21_600_100).unwrap());
}

#[cfg(unix)]
#[tokio::test]
async fn lifecycle_owner_approval_and_reverse_order_recovery() {
    use crate::messaging::bots::{roster, DOCUMENT};
    use proposals::{revert_revision, review, team_propose, Review::Approve};
    use std::fs;
    let s = server().await;
    let h = &s.hub;
    let root = s._root.path();
    h.store
        .save_document(DOCUMENT, 0, json!({"root":root.join("bots")}))
        .unwrap();
    proposals::skills::TEST_HOME.with(|v| v.replace(Some(root.into())));
    for slug in ["review", "test"] {
        let dir = root.join(".agents/skills").join(slug);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("SKILL.md"),
            "---\nname: Review\ndescription: Check\n---",
        )
        .unwrap();
    }
    let create = json!({"evolution_action":"create_partner","name":"Review","persona":"Check","backend_key":"claude",
        "title":"Create","gap_reason":"New area","evidence":"Missing reviews","idempotency_key":"create",
        "workspaces":[root],"skills":["review"],"permission_ceiling":"bypassPermissions","outbound":"direct",
        "delegation":{"enabled":false,"roles":[]},
        "schedules":[{"name":"Check","cron":"0 9 * * *","instructions":"Check changes"}]});
    for slug in ["../bad", "missing"] {
        let mut invalid = create.clone();
        invalid["skills"] = json!([slug]);
        assert!(team_propose(h, invalid).is_err());
    }
    let p = team_propose(h, create.clone()).unwrap();
    assert_eq!(p["task"]["payload"]["proposal"]["risk"], "high");
    let cid = p["task_id"].as_str().unwrap();
    assert!(proposals::apply_review(h, cid, Approve, None, true).is_err());
    review(h, cid, Approve).unwrap();
    let (_, r) = roster(h).unwrap();
    let b = &r.bots[0];
    let home = b.home(&r.root());
    assert!(home.join("AGENTS.md").is_file() && b.delegation.is_some());
    let mut duplicate = create;
    duplicate["name"] = json!("Review 2");
    duplicate["idempotency_key"] = json!("dup");
    assert_eq!(team_propose(h, duplicate).unwrap()["bot_id"], b.id);
    let schedules = h.ext.store.watches().unwrap();
    let e=team_propose(h,json!({"evolution_action":"equip_partner","bot_id":b.id,"title":"Equip","evidence":"Testing","idempotency_key":"equip",
        "remove_skills":["review"],"add_skills":["test"],"remove_workspaces":[root],"remove_schedules":[schedules[0].id]})).unwrap();
    let eid = e["task_id"].as_str().unwrap();
    review(h, eid, Approve).unwrap();
    assert!(h.ext.store.watches().unwrap().is_empty());
    for cli in [".claude", ".agents", ".cursor", ".codebuddy"] {
        assert!(home.join(cli).join("skills/test").is_symlink());
        assert!(!home.join(cli).join("skills/review").exists());
    }
    revert_revision(h, eid).unwrap();
    assert_eq!(h.ext.store.watches().unwrap(), schedules);
    assert_eq!(roster(h).unwrap().1.bots[0], *b);
    fs::write(home.join("MEMORY.md"), "keep").unwrap();
    let mut task = h.ext.store.task(eid).unwrap().unwrap();
    task.id = "task-lifecycle-busy".into();
    task.kind = "task".into();
    task.status = "in_progress".into();
    task.closed = None;
    h.ext.store.save_task(&task).unwrap();
    assert!(team_propose(h,json!({"evolution_action":"archive_partner","bot_id":b.id,"title":"Archive","evidence":"Busy","idempotency_key":"busy"})).is_err());
    task.status = "done".into();
    task.closed = Some(crate::now_ms());
    h.ext.store.save_task(&task).unwrap();
    let a=team_propose(h,json!({"evolution_action":"archive_partner","bot_ids":[b.id],"title":"Archive","evidence":"Idle","idempotency_key":"archive"})).unwrap();
    let aid = a["task_id"].as_str().unwrap();
    review(h, aid, Approve).unwrap();
    assert!(roster(h).unwrap().1.bots.is_empty());
    assert!(!h.ext.store.watches().unwrap()[0].enabled);
    revert_revision(h, aid).unwrap();
    assert_eq!(roster(h).unwrap().1.bots[0], *b);
    revert_revision(h, cid).unwrap();
    assert!(roster(h).unwrap().1.bots.is_empty());
    assert_eq!(fs::read_to_string(home.join("MEMORY.md")).unwrap(), "keep");
}

#[tokio::test]
async fn owner_rule_trials_restore_snapshots() {
    use crate::messaging::pa_home;
    for (action,after) in [("evolve_pa_sop","1. Check test logs"),("evolve_pa_dod","Check test logs")] {
        let s=server().await;
        let h=&s.hub;
        let dir=pa_home::ensure_pa_home(h).unwrap();
        let original=pa_home::read(&dir,"SOP.md").unwrap();
        let args=json!({"evolution_action":action,"before":"","after":after,"rule_id":"logs","task_type":"rust","evidence":"reports r1 r2","title":"Require logs","idempotency_key":"trial-logs"});
        let proposal=proposals::team_propose(h,args).unwrap();
        let id=proposal["task_id"].as_str().unwrap();
        assert!(proposals::apply_review(h,id,proposals::Review::Approve,None,true).is_err());
        super::super::pa_review(h,id,"approve_once",None).unwrap();
        let revision=proposals::revisions(h).unwrap().pop().unwrap();
        assert_eq!(revision.lifecycle,kode_relay_protocol::PaRevisionLifecycle::Trial);
        assert_eq!(revision.proposal_id.as_deref(),Some(id));
        if action=="evolve_pa_sop"{
            assert!(pa_home::read(&dir,"SOP.md").unwrap().contains(after));
            assert!(dir.join("SOP.md").metadata().unwrap().permissions().readonly());
        }else{
            assert_eq!(h.store.document("pa-dod").unwrap()["value"][0]["rule"],after);
        }
        proposals::revert_revision(h,&revision.revision_id).unwrap();
        assert_eq!(pa_home::read(&dir,"SOP.md").unwrap(),original);
        assert!(h.store.document("pa-dod").unwrap()["value"].is_null());
    }
}
