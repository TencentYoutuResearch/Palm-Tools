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
    assert!(std::path::Path::new(draft["path"].as_str().unwrap()).is_dir());
    assert_ne!(draft["path"], json!(repo));
    assert_eq!(git(&["rev-parse", "main"]), initial);
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while recorded.lock().creates.is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(recorded.lock().creates[0]["cwd"], draft["path"]);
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
    s.hub.store.save_document(crate::messaging::session_tree::DOCUMENT, 0, links).unwrap();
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
async fn verification_proposal_upserts_dod_without_creating_tasks() {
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
