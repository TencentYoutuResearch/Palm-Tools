use super::*;

fn role(id: &str, enabled: bool) -> Value {
    json!({"id":id,"name":id,"description":format!("Handle {id}"),
        "profileId":"builtin-claude","enabled":enabled})
}

fn register(s: &Server, id: &str) -> String {
    s.hub
        .store
        .register(crate::messaging::model::RegisterRequest {
            session_id: id.into(),
            runtime: "dsh".into(),
            title: id.into(),
            owner_token: None,
        })
        .unwrap()
        .owner_token
}

async fn get(s: &Server, token: &str, path: &str) -> Value {
    reqwest::Client::new()
        .get(format!("{}/api/v1/messaging/{path}", s.url))
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap()
}

#[tokio::test]
async fn session_policy_summarizes_only_recent_open_tasks_for_the_session_bot() {
    let s = server().await;
    let owner = register(&s, "board-owner");
    let plain = register(&s, "plain");
    let saved = bots(&s, json!({"action":"upsert","bot":{
        "name":"Board owner","backend_key":"claude","delegation":{"enabled":false}
    }})).await;
    let bot = saved["saved_id"].as_str().unwrap();
    bots(&s, json!({"action":"adopt","session":"board-owner","id":bot})).await;
    let first = get(&s, &owner, "session-tools/catalog").await;
    let prompt = first["taskBoard"]["prompt"].as_str().unwrap();
    assert!(prompt.contains("bot_task_update") && prompt.contains("task_id"));
    assert_eq!(first["taskBoard"]["openTasks"], json!([]));
    assert_eq!(first["delegationEnabled"], false);

    let save = |id: &str, bot: &str, kind: &str, status: &str, updated: u64, closed| {
        s.hub.ext.store.save_task(&super::super::store::TaskRecord {
            id: id.into(),
            bot: bot.into(),
            kind: kind.into(),
            title: format!("Follow up\n{id}"),
            detail: "omit this detail".into(),
            status: status.into(),
            reason: "Waiting\nfor verification".into(),
            payload: json!({"private":true}),
            session_id: None,
            session_uuid: None,
            due: None,
            nudged: 0,
            last_activity: 0,
            created: 0,
            updated,
            closed,
        }).unwrap();
    };
    for i in 0..13 {
        save(&format!("open-{i}"), bot, "task", if i == 12 { "waiting" } else { "planned" }, i, None);
    }
    save("closed", bot, "task", "waiting", 13, Some(1));
    save("done", bot, "task", "done", 14, Some(1));
    save("cancelled", bot, "task", "cancelled", 15, None);
    save("plan", bot, "plan", "needs_user", 16, None);
    save("foreign", "another-bot", "task", "needs_user", 17, None);

    let directory = get(&s, &owner, "session-tools/catalog").await;
    let tools = get(&s, &owner, "session-tools").await;
    assert_eq!(directory["taskBoard"], tools["taskBoard"]);
    let tasks = directory["taskBoard"]["openTasks"].as_array().unwrap();
    let ids: Vec<_> = tasks.iter().map(|task| task["id"].as_str().unwrap()).collect();
    assert_eq!(ids, (1..=12).rev().map(|i| format!("open-{i}")).collect::<Vec<_>>());
    assert_eq!(tasks[0], json!({
        "id":"open-12","title":"Follow up open-12","status":"waiting","wait_reason":"Waiting for verification"
    }));
    assert_eq!(tasks[1], json!({"id":"open-11","title":"Follow up open-11","status":"planned"}));
    assert!(get(&s, &plain, "session-tools/catalog").await.get("taskBoard").is_none());

    crate::messaging::integrations::change(
        &s.hub,
        crate::messaging::integrations::Change {
            messaging_enabled: Some(false),
            ..Default::default()
        },
    ).unwrap();
    assert_eq!(get(&s, &owner, "session-tools").await, json!({"tools":[]}));
}

#[tokio::test]
async fn bots_snapshot_all_roles_and_legacy_edits_preserve_independent_settings() {
    let s = server().await;
    let set_global = |revision, id: &str| {
        s.hub
            .store
            .save_document(
                "delegation-roles",
                revision,
                json!({"version":1,"roles":[role(id,true),role("paused",false)]}),
            )
            .unwrap();
        crate::messaging::integrations::change(
            &s.hub,
            crate::messaging::integrations::Change {
                delegation_trigger_prompt: Some(format!("Route to {id}")),
                ..Default::default()
            },
        )
        .unwrap();
    };
    let create = |name: &str| json!({"action":"upsert","bot":{"name":name,"backend_key":"claude"}});
    set_global(0, "first");
    let first = bots(&s, create("A")).await;
    let id = &first["saved_id"];
    set_global(1, "latest");
    let second = bots(&s, create("B")).await;
    for (index, name) in [(0, "first"), (1, "latest")] {
        assert_eq!(
            second["bots"][index]["delegation"],
            json!({
                "roles":[role(name,true),role("paused",false)],"triggerPrompt":format!("Route to {name}")
            })
        );
    }
    let mut edit = create("A2");
    edit["bot"]["id"] = id.clone();
    let mut custom = edit.clone();
    custom["bot"]["delegation"] = json!({"enabled":false,"roles":[]});
    custom["bot"]["memory"] = json!({"enabled":true,"autoRecall":false,"defaultScope":"bot"});
    bots(&s, custom.clone()).await;
    edit["bot"]["avatar"] = json!("fox");
    edit["bot"]["workspaces"] = json!([]);
    bots(&s, edit.clone()).await;
    let saved = get(&s, ADMIN, "workbench/bots").await;
    for key in ["memory", "delegation"] {
        assert_eq!(saved["bots"][0][key], custom["bot"][key]);
    }
    assert_eq!(saved["bots"][1]["delegation"], second["bots"][1]["delegation"]);
    assert!(saved["bots"][1].get("memory").is_none());
    edit["bot"]["delegation"] = Value::Null;
    let cleared = bots(&s, edit.clone()).await;
    assert!(cleared["bots"][0].get("delegation").is_none());
    assert_eq!(cleared["bots"][0]["memory"], custom["bot"]["memory"]);
    edit["bot"]["memory"] = Value::Null;
    assert!(bots(&s, edit).await["bots"][0].get("memory").is_none());
}

#[tokio::test]
async fn bot_validation_rejects_invalid_scopes_prompts_and_roles() {
    let s = server().await;
    let mut model = role("review", true);
    model["model"] = json!("model");
    model["modelConfig"] = json!({"bad option":"x"});
    for patch in [
        json!({"memory":{"defaultScope":"bot:other"}}),
        json!({"delegation":{"triggerPrompt":"bad\u{7}prompt"}}),
        json!({"delegation":{"triggerPrompt":"规".repeat(4001)}}),
        json!({"delegation":{"roles":[role("bad id",true)]}}),
        json!({"delegation":{"roles":[role("same",true),role("same",false)]}}),
        json!({"delegation":{"roles":[model]}}),
        json!({"delegation":{"roles":(0..65).map(|i| role(&format!("r{i}"),true)).collect::<Vec<_>>()}}),
    ] {
        let mut bot = patch;
        bot["name"] = json!("A");
        bot["backend_key"] = json!("claude");
        let response = reqwest::Client::new()
            .post(format!("{}/api/v1/messaging/workbench/bots", s.url))
            .bearer_auth(ADMIN)
            .json(&json!({"action":"upsert","bot":bot}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::BAD_REQUEST, "{bot}");
    }
}

#[tokio::test]
async fn child_lists_and_executes_only_its_bots_roles_and_obeys_live_disable() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let main_token = register(&s, "main");
    let token = register(&s, "child");
    let work = tempfile::tempdir().unwrap();
    // The mock host accepts creates, but role resolution still checks the Agent registry.
    let mut agents = s.hub.store.document("agents").unwrap();
    let revision = agents["revision"].as_u64().unwrap();
    let value = &mut agents["value"];
    value["profiles"].as_array_mut().unwrap().push(json!({
        "id":"review-agent","type":"codex","name":"Reviewer","origin":"custom"
    }));
    value["desktop_ids"]["review-agent"] = json!("custom-review");
    value["desktop_backends"]["custom-review"] = json!({
        "command":"test-cli","protocol":"codex","enabled":true,"args":[],"model_flag":"--model"
    });
    s.hub.store.save_document("agents", revision, value.take()).unwrap();
    s.hub
        .store
        .save_document(
            "delegation-roles",
            0,
            json!({"version":1,"roles":[role("global",true)]}),
        )
        .unwrap();
    let mut local = role("local", true);
    local["profileId"] = json!("review-agent");
    let mut bot = json!({"name":"A","backend_key":"claude",
        "delegation":{"triggerPrompt":"  local only  ","roles":[local,role("off",false)]}});
    let saved = bots(&s, json!({"action":"upsert","bot":bot})).await;
    bot["id"] = saved["saved_id"].clone();
    bots(&s, json!({"action":"adopt","session":"main","id":bot["id"]})).await;
    s.hub
        .store
        .save_document(
            "session-tree",
            0,
            json!({"links":{"child":{"parent":"helper"},"helper":{"parent":"main"}}}),
        )
        .unwrap();
    let main_catalog = get(&s, &main_token, "session-tools/catalog").await;
    assert_eq!(main_catalog["botId"], bot["id"]);
    assert_eq!(main_catalog["delegationAutoTrigger"], true);
    assert_eq!(main_catalog["delegationTrigger"]["prompt"], "local only");
    let tools = get(&s, &token, "session-tools").await;
    let catalog = get(&s, &token, "session-tools/catalog").await;
    assert_eq!(catalog["botId"], bot["id"]);
    assert_eq!(catalog["delegationEnabled"], true);
    assert_eq!(catalog["delegationAutoTrigger"], false);
    assert!(catalog.get("delegationTrigger").is_none());
    assert_eq!(catalog["delegationRoles"], tools["delegationRoles"]);
    assert_eq!(catalog["delegationRoles"].as_array().unwrap().len(), 1);
    let create = tools["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "kode_sessions_create")
        .unwrap();
    let description = create["inputSchema"]["properties"]["role_id"]["description"]
        .as_str()
        .unwrap();
    assert!(description.contains("Handle local") && !description.contains("Handle global"));
    let client = reqwest::Client::new();
    let call = |id: &str| {
        client
            .post(format!("{}/api/v1/messaging/session-tools/call", s.url))
            .bearer_auth(&token)
            .json(&json!({"name":"kode_sessions_create","arguments":{
            "role_id":id,"idempotency_key":id,"title":"Review-Task","task":"inspect",
            "runtime":"tui","cwd":work.path()}}))
            .send()
    };
    for id in ["global", "off"] {
        assert!(call(id)
            .await
            .unwrap()
            .text()
            .await
            .unwrap()
            .contains("disabled or no longer exists"));
    }
    let result: Value = call("local").await.unwrap().json().await.unwrap();
    assert_eq!(result["role_id"], "local", "{result}");
    assert_eq!(recorded.lock().creates[0]["backend_key"], "custom-review");
    bot["delegation"]["enabled"] = json!(false);
    bots(&s, json!({"action":"upsert","bot":bot})).await;
    let disabled = get(&s, &token, "session-tools").await;
    assert_eq!(disabled["delegationEnabled"], false);
    assert!(!disabled["tools"]
        .as_array()
        .unwrap()
        .iter()
        .any(|t| t["name"] == "kode_sessions_create"));
    assert_eq!(
        get(&s, &token, "session-tools/catalog").await["delegationRoles"],
        json!([])
    );
    assert_eq!(call("local").await.unwrap().status(), reqwest::StatusCode::FORBIDDEN);
    assert_eq!(recorded.lock().creates.len(), 1);
}

#[tokio::test]
async fn bot_memory_overrides_global_and_keeps_author_project_and_private_scope() {
    let s = server().await;
    let root = s._root.path().join("vault");
    *s.hub.memory.lock() = Some(Arc::new(crate::MemoryHandle {
        store: tokio::sync::Mutex::new(kode_memory::MemoryStore::open(&root).unwrap()),
        budget: tokio::sync::Mutex::new(kode_memory::BudgetStore::open(&root).unwrap()),
        root: root.clone(),
    }));
    let project = s._root.path().join("demo");
    std::fs::create_dir_all(project.join(".git")).unwrap();
    let scope = kode_memory::runtime_context::project_scope(&root, &project)
        .unwrap()
        .unwrap();
    let token = register(&s, "memory-session");
    let memory = json!({"enabled":true,"autoRecall":false,"defaultScope":"bot"});
    let mut bot = json!({"name":"A","backend_key":"claude","memory":memory});
    let saved = bots(&s, json!({"action":"upsert","bot":bot})).await;
    bot["id"] = saved["saved_id"].clone();
    let private = format!("bot:{}", bot["id"].as_str().unwrap());
    s.ctx
        .runtimes
        .publish(
            &s.ctx,
            serde_json::from_value(json!({
                "runtime":"dsh","boot_id":"test","sessions":[{"session_id":"memory-session",
                    "dto":{"bot_id":bot["id"],"backend_key":"claude","cwd":project,"status":"idle"},"events":[]}]
            }))
            .unwrap(),
        )
        .unwrap();
    let global = |enabled| {
        crate::messaging::integrations::change(
            &s.hub,
            crate::messaging::integrations::Change {
                memory_enabled: Some(enabled),
                ..Default::default()
            },
        )
        .unwrap()
    };
    global(false);
    assert_eq!(get(&s, ADMIN, "integrations").await["memory_enabled"], false);
    assert_eq!(
        get(&s, &token, "integrations?delegation=false").await["memory_enabled"],
        true
    );
    let mut catalog = get(&s, &token, "session-tools/catalog").await;
    let policy = catalog["memoryConfig"].as_object_mut().unwrap();
    let digest = policy.remove("auto_digest").unwrap();
    assert!(digest["enabled"].is_boolean());
    assert!(digest["on_child_report"].is_boolean());
    assert!(digest["backends"].is_null());
    assert_eq!(catalog["memoryConfig"], memory);
    let client = reqwest::Client::new();
    let tool = |name: &str, args: Value| {
        client
            .post(format!("{}/api/v1/messaging/memory/tool", s.url))
            .bearer_auth(&token)
            .json(&json!({"name":name,"arguments":args}))
            .send()
    };
    let budget: Value = tool("memory_budget_status", json!({}))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(budget["scope"], private, "{budget}");
    assert_eq!(budget["author"], private);
    assert!(tool("memory_search", json!({"scope":"bot:foreign","query":"x"}))
        .await
        .unwrap()
        .status()
        .is_client_error());
    assert!(tool("memory_search", json!({"scope":scope,"query":"x"}))
        .await
        .unwrap()
        .status()
        .is_success());
    tool("memory_propose", json!({"body":"Private fact for the isolated bot."}))
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    bot["memory"]["defaultScope"] = json!("shared");
    bots(&s, json!({"action":"upsert","bot":bot})).await;
    tool("memory_propose", json!({"body":"A shared rule for all teams."}))
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let all = get(&s, ADMIN, "memory/pending").await;
    assert!(all["pending"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["scope"] == "shared" && p["author"] == private));
    let pending_path = format!("memory/pending?scope={private}");
    let pending = get(&s, ADMIN, &pending_path).await;
    assert_eq!(pending["stats"]["pending"], 1);
    assert_eq!(pending["energy_by_author"][0]["author"], private);
    let id = pending["pending"][0]["id"].as_str().unwrap();
    client
        .post(format!("{}/api/v1/messaging/memory/pending/{id}/review", s.url))
        .bearer_auth(ADMIN)
        .json(&json!({"verdict":{"kind":"approve"}}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(get(&s, ADMIN, &pending_path).await["stats"]["active_facts"], 1);
    assert_eq!(
        get(&s, ADMIN, &format!("memory/facts?scope={private}")).await["facts"][0]["id"],
        id
    );
    bot["memory"]["defaultScope"] = json!("project");
    bots(&s, json!({"action":"upsert","bot":bot})).await;
    let budget: Value = tool("memory_budget_status", json!({}))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(budget["scope"], scope);
    global(true);
    bot["memory"]["enabled"] = json!(false);
    bots(&s, json!({"action":"upsert","bot":bot})).await;
    assert_eq!(
        get(&s, &token, "integrations?delegation=false").await["memory_enabled"],
        false
    );
    assert!(tool("memory_budget_status", json!({}))
        .await
        .unwrap()
        .text()
        .await
        .unwrap()
        .contains("disabled"));
}

#[tokio::test]
async fn delegation_auto_scope_composes_with_per_bot_overrides_and_keeps_roles_available() {
    let s = server().await;
    s.hub
        .store
        .save_document(
            "delegation-roles",
            0,
            json!({"version":1,"roles":[role("qa", true)]}),
        )
        .unwrap();
    let plain = register(&s, "plain-session");
    let bot_inherit = register(&s, "bot-inherit-main");
    let bot_force = register(&s, "bot-force-main");
    let bot_off = register(&s, "bot-off-main");

    let saved_inherit = bots(&s, json!({"action":"upsert","bot":{
        "name":"Inherit","backend_key":"claude","delegation":{"roles":[role("qa", true)]}
    }})).await;
    let saved_force = bots(&s, json!({"action":"upsert","bot":{
        "name":"Force","backend_key":"claude","delegation":{"enabled":true,"triggerPrompt":"Force rule","roles":[role("qa", true)]}
    }})).await;
    let saved_off = bots(&s, json!({"action":"upsert","bot":{
        "name":"Off","backend_key":"claude","delegation":{"enabled":false,"roles":[role("qa", true)]}
    }})).await;
    bots(&s, json!({"action":"adopt","session":"bot-inherit-main","id":saved_inherit["saved_id"]})).await;
    bots(&s, json!({"action":"adopt","session":"bot-force-main","id":saved_force["saved_id"]})).await;
    bots(&s, json!({"action":"adopt","session":"bot-off-main","id":saved_off["saved_id"]})).await;

    let set_scope = |scope| {
        crate::messaging::integrations::change(
            &s.hub,
            crate::messaging::integrations::Change {
                delegation_auto_scope: Some(scope),
                ..Default::default()
            },
        )
        .unwrap();
    };

    // 1. Default "partners": plain session has roles for manual delegation but no auto-trigger; partners auto-trigger unless disabled.
    let p_cat = get(&s, &plain, "session-tools/catalog").await;
    assert_eq!(p_cat["delegationEnabled"], true);
    assert_eq!(p_cat["delegationAutoScope"], "partners");
    assert_eq!(p_cat["delegationAutoTrigger"], false);
    assert!(p_cat.get("delegationTrigger").is_none());
    assert_eq!(p_cat["delegationRoles"].as_array().unwrap().len(), 1);

    let i_cat = get(&s, &bot_inherit, "session-tools/catalog").await;
    assert_eq!(i_cat["delegationAutoTrigger"], true);
    assert!(i_cat["delegationTrigger"]["prompt"].as_str().is_some());

    let f_cat = get(&s, &bot_force, "session-tools/catalog").await;
    assert_eq!(f_cat["delegationAutoTrigger"], true);
    assert_eq!(f_cat["delegationTrigger"]["prompt"], "Force rule");

    let o_cat = get(&s, &bot_off, "session-tools/catalog").await;
    assert_eq!(o_cat["delegationEnabled"], false);
    assert_eq!(o_cat["delegationAutoTrigger"], false);
    assert!(o_cat.get("delegationTrigger").is_none());

    // 2. "explicit": plain + inherit partner do not auto-trigger, but force-enabled partner still auto-triggers.
    set_scope(crate::messaging::integrations::DelegationAutoScope::Explicit);
    let p_exp = get(&s, &plain, "session-tools/catalog").await;
    assert_eq!(p_exp["delegationAutoScope"], "explicit");
    assert_eq!(p_exp["delegationAutoTrigger"], false);
    assert!(p_exp.get("delegationTrigger").is_none());
    assert_eq!(p_exp["delegationRoles"].as_array().unwrap().len(), 1);

    let i_exp = get(&s, &bot_inherit, "session-tools/catalog").await;
    assert_eq!(i_exp["delegationEnabled"], true);
    assert_eq!(i_exp["delegationAutoTrigger"], false);
    assert!(i_exp.get("delegationTrigger").is_none());
    assert_eq!(i_exp["delegationRoles"].as_array().unwrap().len(), 1);

    let f_exp = get(&s, &bot_force, "session-tools/catalog").await;
    assert_eq!(f_exp["delegationAutoTrigger"], true);
    assert_eq!(f_exp["delegationTrigger"]["prompt"], "Force rule");

    // 3. "all": plain + inherit + force auto-trigger; disabled partner stays off.
    set_scope(crate::messaging::integrations::DelegationAutoScope::All);
    let p_all = get(&s, &plain, "session-tools/catalog").await;
    assert_eq!(p_all["delegationAutoScope"], "all");
    assert_eq!(p_all["delegationAutoTrigger"], true);
    assert!(p_all["delegationTrigger"]["prompt"].as_str().is_some());
    assert_eq!(get(&s, &bot_off, "session-tools/catalog").await["delegationAutoTrigger"], false);
}

#[tokio::test]
async fn child_sessions_never_receive_delegation_auto_trigger_in_catalog_or_tools() {
    let s = server().await;
    s.hub
        .store
        .save_document(
            "delegation-roles",
            0,
            json!({"version":1,"roles":[role("qa", true)]}),
        )
        .unwrap();
    let plain_parent = register(&s, "plain-parent");
    let plain_child = register(&s, "plain-child");
    let bot_parent = register(&s, "bot-force-parent");
    let bot_child = register(&s, "bot-force-child");

    let saved_bot = bots(&s, json!({"action":"upsert","bot":{
        "name":"ForceBot","backend_key":"claude","delegation":{"enabled":true,"triggerPrompt":"Force rule","roles":[role("qa", true)]}
    }})).await;
    let bot_id = saved_bot["saved_id"].as_str().unwrap().to_owned();
    bots(&s, json!({"action":"adopt","session":"bot-force-parent","id":bot_id})).await;

    crate::messaging::session_tree::link(
        &s.hub.store,
        crate::messaging::session_tree::Link {
            child: "bot-force-child",
            child_id: None,
            child_node_id: None,
            parent: "bot-force-parent",
            parent_id: None,
            kind: "helper",
            title: "Bot helper",
            agent: None,
            model: None,
        },
    );
    crate::messaging::session_tree::link(
        &s.hub.store,
        crate::messaging::session_tree::Link {
            child: "plain-child",
            child_id: None,
            child_node_id: None,
            parent: "plain-parent",
            parent_id: None,
            kind: "helper",
            title: "Plain helper",
            agent: None,
            model: None,
        },
    );

    let set_scope = |scope| {
        crate::messaging::integrations::change(
            &s.hub,
            crate::messaging::integrations::Change {
                delegation_auto_scope: Some(scope),
                ..Default::default()
            },
        )
        .unwrap();
    };

    // Parent partner still gets auto-trigger under default "partners" scope, while its child does not.
    let parent_cat = get(&s, &bot_parent, "session-tools/catalog").await;
    assert_eq!(parent_cat["delegationAutoTrigger"], true);
    assert_eq!(parent_cat["delegationTrigger"]["prompt"], "Force rule");

    for scope in [
        crate::messaging::integrations::DelegationAutoScope::Partners,
        crate::messaging::integrations::DelegationAutoScope::Explicit,
        crate::messaging::integrations::DelegationAutoScope::All,
    ] {
        set_scope(scope);
        for endpoint in ["session-tools/catalog", "session-tools"] {
            let child_resp = get(&s, &bot_child, endpoint).await;
            assert_eq!(child_resp["botId"], bot_id);
            assert_eq!(child_resp["delegationEnabled"], true);
            assert_eq!(child_resp["delegationAutoTrigger"], false);
            assert!(child_resp.get("delegationTrigger").is_none());
            assert_eq!(child_resp["delegationRoles"].as_array().unwrap().len(), 1);
            assert_eq!(child_resp["memoryConfig"]["read_only"], true);
        }
    }

    // Under "all", a plain parent auto-triggers while its child never does.
    let plain_parent_cat = get(&s, &plain_parent, "session-tools/catalog").await;
    assert_eq!(plain_parent_cat["delegationAutoScope"], "all");
    assert_eq!(plain_parent_cat["delegationAutoTrigger"], true);
    assert!(plain_parent_cat["delegationTrigger"]["prompt"].as_str().is_some());

    let plain_child_cat = get(&s, &plain_child, "session-tools/catalog").await;
    assert_eq!(plain_child_cat["delegationAutoScope"], "all");
    assert_eq!(plain_child_cat["delegationAutoTrigger"], false);
    assert!(plain_child_cat.get("delegationTrigger").is_none());
    assert_eq!(plain_child_cat["delegationRoles"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn bot_target_delegation_catalog_child_main_and_guards() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let work = tempfile::tempdir().unwrap();
    let http = reqwest::Client::new();

    // Register 4 partners: A (Arch), B (Designer with main session), C (Reviewer), D (QA).
    let bot_b_res = bots(&s, json!({"action":"upsert","bot":{
        "name":"小艺（设计）","backend_key":"claude","model":"claude-sonnet-4-6",
        "persona":"你是 UI 视觉与交互专家。","tagline":"UI 交互与走查"
    }})).await;
    let bot_b = bot_b_res["saved_id"].as_str().unwrap().to_owned();
    let bot_c_res = bots(&s, json!({"action":"upsert","bot":{
        "name":"深思（审查）","backend_key":"claude","model":"claude-opus-4-6"
    }})).await;
    let bot_c = bot_c_res["saved_id"].as_str().unwrap().to_owned();
    let bot_d_res = bots(&s, json!({"action":"upsert","bot":{
        "name":"质检","backend_key":"claude"
    }})).await;
    let bot_d = bot_d_res["saved_id"].as_str().unwrap().to_owned();

    // Register main session for Bot B so main-mode delivery can queue to it.
    let bot_b_main_token = register(&s, "session-bot-b-main");
    bots(&s, json!({"action":"set_main_session","id":bot_b,"session":{"runtime":"dsh","session_id":"session-bot-b-main"}})).await;

    // Create Bot A with two bot-targeted roles pointing to Bot B (child with maxDepth=2, and main).
    let bot_a_res = bots(&s, json!({"action":"upsert","bot":{
        "name":"主架构师","backend_key":"claude",
        "delegation":{"roles":[
            {"id":"design-child","name":"UI 走查","description":"输出交互走查","targetKind":"bot","botId":bot_b,"botSessionMode":"child","maxDepth":2,"enabled":true},
            {"id":"design-main","name":"设计主会话","description":"同步设计决议","targetKind":"bot","botId":bot_b,"botSessionMode":"main","enabled":true}
        ]}
    }})).await;
    let bot_a = bot_a_res["saved_id"].as_str().unwrap().to_owned();
    let bot_a_token = register(&s, "session-bot-a-main");
    bots(&s, json!({"action":"set_main_session","id":bot_a,"session":{"runtime":"dsh","session_id":"session-bot-a-main"}})).await;

    // Save-time guards: self-delegation (ERR_SELF_DELEGATION), missing bot (ERR_BOT_UNAVAILABLE), fallback forbidden.
    for (bad_role, expected_err) in [
        (json!({"id":"self-loop","name":"Self","description":"No","targetKind":"bot","botId":bot_a,"enabled":true}), "ERR_SELF_DELEGATION"),
        (json!({"id":"dead-bot","name":"Dead","description":"No","targetKind":"bot","botId":"bot_nonexistent","enabled":true}), "ERR_BOT_UNAVAILABLE"),
        (json!({"id":"has-fb","name":"FB","description":"No","targetKind":"bot","botId":bot_b,"fallback":{"profileId":"builtin-claude"},"enabled":true}), "unknown field"),
    ] {
        let resp = http
            .post(format!("{}/api/v1/messaging/workbench/bots", s.url))
            .bearer_auth(ADMIN)
            .json(&json!({"action":"upsert","bot":{
                "id":bot_a,"name":"主架构师","backend_key":"claude",
                "delegation":{"roles":[bad_role]}
            }}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::BAD_REQUEST);
        let body = resp.text().await.unwrap();
        assert!(body.contains(expected_err), "expected {expected_err} in {body}");
    }

    // Catalog exposes target_kind, bot_id, bot_name, bot_session_mode, bot_status and available bots summary (without self or persona).
    let catalog = get(&s, &bot_a_token, "session-tools/catalog").await;
    let roles = catalog["delegationRoles"].as_array().unwrap();
    assert_eq!(roles.len(), 2);
    let child_role = roles.iter().find(|r| r["id"] == "design-child").unwrap();
    assert_eq!(child_role["target_kind"], "bot");
    assert_eq!(child_role["bot_id"], bot_b);
    assert_eq!(child_role["bot_name"], "小艺（设计）");
    assert_eq!(child_role["bot_session_mode"], "child");
    assert_eq!(child_role["bot_status"], "available");
    let main_role = roles.iter().find(|r| r["id"] == "design-main").unwrap();
    assert_eq!(main_role["bot_session_mode"], "main");

    let available_bots = catalog["bots"].as_array().unwrap();
    assert!(available_bots.iter().any(|b| b["id"] == bot_b && b["name"] == "小艺（设计）" && b["status"] == "available" && b["has_main_session"] == true));
    assert!(!available_bots.iter().any(|b| b["id"] == bot_a), "caller's own bot must be excluded");
    assert!(!catalog["bots"].to_string().contains("UI 视觉与交互专家"), "persona must never leak in catalog");

    let call = |token: String, args: Value| {
        let http = http.clone();
        let url = format!("{}/api/v1/messaging/session-tools/call", s.url);
        async move {
            http.post(url)
                .bearer_auth(token)
                .json(&json!({"name":"kode_sessions_create","arguments":args}))
                .send()
                .await
                .unwrap()
        }
    };

    // 1) Dispatch via role_id (child mode): spawns isolated child under Bot B with Bot B's latest model & persona.
    let child_args = json!({
        "title":"UI-Audit","task":"走查暗色主题","idempotency_key":"bot-child-1",
        "role_id":"design-child","runtime":"tui","cwd":work.path()
    });
    let res1: Value = call(bot_a_token.clone(), child_args.clone())
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(res1["created"], true);
    assert_eq!(res1["target_kind"], "bot");
    assert_eq!(res1["bot_id"], bot_b);
    assert_eq!(res1["bot_name"], "小艺（设计）");
    assert_eq!(res1["bot_session_mode"], "child");
    assert_eq!(res1["role_id"], "design-child");
    assert_eq!(res1["model"], "claude-sonnet-4-6");
    assert_eq!(res1["delegation_chain"], json!([bot_a, bot_b]));
    assert_eq!(recorded.lock().creates.len(), 1);
    assert_eq!(recorded.lock().creates[0]["model"], "claude-sonnet-4-6");
    assert!(recorded.lock().creates[0]["system_prompt"].as_str().unwrap().contains("UI 视觉与交互专家"));

    // Idempotent retry returns identical result without spawning another session.
    let res1_retry: Value = call(bot_a_token.clone(), child_args)
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(res1_retry, res1);
    assert_eq!(recorded.lock().creates.len(), 1);

    // 2) From Bot B's child session: test ERR_SELF_DELEGATION, ERR_DELEGATION_CYCLE (A -> B -> A), and maxDepth=2.
    let b_child_sid = res1["target"]["session_id"].as_str().unwrap().to_owned();
    let b_child_token = s.hub.store.db_token(&b_child_sid).unwrap().unwrap();

    // B -> B: ERR_SELF_DELEGATION
    let self_resp = call(b_child_token.clone(), json!({
        "title":"Self-Check","task":"ping","idempotency_key":"self-err",
        "bot_id":bot_b,"runtime":"tui","cwd":work.path()
    })).await;
    assert_eq!(self_resp.status(), reqwest::StatusCode::BAD_REQUEST);
    assert!(self_resp.text().await.unwrap().contains("ERR_SELF_DELEGATION"));

    // B -> A (indirect cycle A -> B -> A): ERR_DELEGATION_CYCLE
    let cycle_resp = call(b_child_token.clone(), json!({
        "title":"Back-To-A","task":"ping","idempotency_key":"cycle-err",
        "bot_id":bot_a,"runtime":"tui","cwd":work.path()
    })).await;
    assert_eq!(cycle_resp.status(), reqwest::StatusCode::BAD_REQUEST);
    assert!(cycle_resp.text().await.unwrap().contains("ERR_DELEGATION_CYCLE"));

    // B -> C (D1 -> D2, allowed by maxDepth=2): succeeds with chain [A, B, C].
    let res2: Value = call(b_child_token.clone(), json!({
        "title":"Code-Review","task":"review","idempotency_key":"hop-c",
        "bot_id":bot_c,"runtime":"tui","cwd":work.path()
    }))
    .await
    .error_for_status()
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(res2["delegation_chain"], json!([bot_a, bot_b, bot_c]));

    // C -> D (D2 -> D3, exceeds inherited maxDepth=2): blocked with ERR_MAX_DEPTH_EXCEEDED!
    let c_child_sid = res2["target"]["session_id"].as_str().unwrap().to_owned();
    let c_child_token = s.hub.store.db_token(&c_child_sid).unwrap().unwrap();
    let depth_resp = call(c_child_token, json!({
        "title":"Too-Deep","task":"ping","idempotency_key":"depth-err",
        "bot_id":bot_d,"runtime":"tui","cwd":work.path()
    })).await;
    assert_eq!(depth_resp.status(), reqwest::StatusCode::FORBIDDEN);
    assert!(depth_resp.text().await.unwrap().contains("ERR_MAX_DEPTH_EXCEEDED"));

    // 3) Direct bot_id + bot_session_mode="main": queues message to Bot B's main session without creating a new session.
    let creates_before = recorded.lock().creates.len();
    let main_res: Value = call(bot_a_token.clone(), json!({
        "title":"Design-Decision","task":"记录暗色模式最终规范","idempotency_key":"bot-main-1",
        "bot_id":bot_b,"bot_session_mode":"main"
    }))
    .await
    .error_for_status()
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(main_res["created"], false);
    assert_eq!(main_res["delivered_to_main"], true);
    assert_eq!(main_res["bot_session_mode"], "main");
    assert_eq!(main_res["target"]["session_id"], "session-bot-b-main");
    assert_eq!(recorded.lock().creates.len(), creates_before, "main mode must not spawn a new session");
    let msg_id = main_res["message_id"].as_str().unwrap();
    let msg = get(&s, &bot_b_main_token, &format!("messages/{msg_id}")).await;
    assert!(msg["content"].as_str().unwrap().contains("记录暗色模式最终规范"));

    // 4) Delete Bot B -> catalog marks bot_status="unavailable" and dispatch fails with ERR_BOT_UNAVAILABLE (no fallback).
    bots(&s, json!({"action":"delete","id":bot_b})).await;
    let after_delete_catalog = get(&s, &bot_a_token, "session-tools/catalog").await;
    let broken_role = after_delete_catalog["delegationRoles"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "design-child")
        .unwrap();
    assert_eq!(broken_role["bot_status"], "unavailable");

    for (key, args) in [
        ("dead-role", json!({"title":"Dead-Role","task":"check","idempotency_key":"dead-role","role_id":"design-child","runtime":"tui","cwd":work.path()})),
        ("dead-direct", json!({"title":"Dead-Direct","task":"check","idempotency_key":"dead-direct","bot_id":bot_b,"runtime":"tui","cwd":work.path()})),
    ] {
        let resp = call(bot_a_token.clone(), args).await;
        assert_eq!(resp.status(), reqwest::StatusCode::BAD_REQUEST, "{key}");
        assert!(resp.text().await.unwrap().contains("ERR_BOT_UNAVAILABLE"), "{key}");
    }
}

#[tokio::test]
async fn main_mode_persists_lineage_across_concurrent_deliveries_and_enforces_cycle_and_depth() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let work = tempfile::tempdir().unwrap();
    let http = reqwest::Client::new();

    // Bots A, X -> B (main) -> A/X/C.
    let bot_b = bots(&s, json!({"action":"upsert","bot":{"name":"PartnerB","backend_key":"claude"}}))
        .await["saved_id"]
        .as_str()
        .unwrap()
        .to_owned();
    let bot_c = bots(&s, json!({"action":"upsert","bot":{"name":"PartnerC","backend_key":"claude"}}))
        .await["saved_id"]
        .as_str()
        .unwrap()
        .to_owned();
    let bot_a = bots(&s, json!({"action":"upsert","bot":{
        "name":"PartnerA","backend_key":"claude",
        "delegation":{"roles":[
            {"id":"to-b-d1","name":"To B Depth 1","description":"One hop only","targetKind":"bot","botId":bot_b,"botSessionMode":"main","maxDepth":1,"enabled":true}
        ]}
    }})).await["saved_id"].as_str().unwrap().to_owned();
    let bot_x = bots(&s, json!({"action":"upsert","bot":{
        "name":"PartnerX","backend_key":"claude",
        "delegation":{"roles":[
            {"id":"to-b-d3","name":"To B Depth 3","description":"Three hops","targetKind":"bot","botId":bot_b,"botSessionMode":"main","maxDepth":3,"enabled":true}
        ]}
    }})).await["saved_id"].as_str().unwrap().to_owned();

    let token_a = register(&s, "session-p1-a");
    let token_x = register(&s, "session-p1-x");
    let token_b = register(&s, "session-p1-b-main");
    bots(&s, json!({"action":"set_main_session","id":bot_a,"session":{"runtime":"dsh","session_id":"session-p1-a"}})).await;
    bots(&s, json!({"action":"set_main_session","id":bot_x,"session":{"runtime":"dsh","session_id":"session-p1-x"}})).await;
    bots(&s, json!({"action":"set_main_session","id":bot_b,"session":{"runtime":"dsh","session_id":"session-p1-b-main"}})).await;

    let call = |token: String, args: Value| {
        let http = http.clone();
        let url = format!("{}/api/v1/messaging/session-tools/call", s.url);
        async move {
            http.post(url)
                .bearer_auth(token)
                .json(&json!({"name":"kode_sessions_create","arguments":args}))
                .send()
                .await
                .unwrap()
        }
    };

    // Concurrent deliveries from A (maxDepth=1) and X (maxDepth=3) to B's main session must not clobber each other.
    let (res_a, res_x) = tokio::join!(
        call(token_a.clone(), json!({
            "title":"From-A","task":"handle from A","idempotency_key":"p1-from-a","role_id":"to-b-d1"
        })),
        call(token_x.clone(), json!({
            "title":"From-X","task":"handle from X","idempotency_key":"p1-from-x","role_id":"to-b-d3"
        })),
    );
    assert_eq!(res_a.status(), reqwest::StatusCode::OK);
    assert_eq!(res_x.status(), reqwest::StatusCode::OK);

    // B omits optional `delegation_chain`:
    // 1) B -> A must be rejected with ERR_DELEGATION_CYCLE.
    let back_to_a = call(token_b.clone(), json!({
        "title":"Cycle-A","task":"loop back","idempotency_key":"p1-back-a",
        "bot_id":bot_a,"runtime":"tui","cwd":work.path()
    })).await;
    assert_eq!(back_to_a.status(), reqwest::StatusCode::BAD_REQUEST);
    assert!(back_to_a.text().await.unwrap().contains("ERR_DELEGATION_CYCLE"));

    // 2) B -> X must ALSO be rejected with ERR_DELEGATION_CYCLE (proving concurrent edges did not overwrite each other).
    let back_to_x = call(token_b.clone(), json!({
        "title":"Cycle-X","task":"loop back","idempotency_key":"p1-back-x",
        "bot_id":bot_x,"runtime":"tui","cwd":work.path()
    })).await;
    assert_eq!(back_to_x.status(), reqwest::StatusCode::BAD_REQUEST);
    assert!(back_to_x.text().await.unwrap().contains("ERR_DELEGATION_CYCLE"));

    // 3) B -> C must be rejected with ERR_MAX_DEPTH_EXCEEDED (strictest remainingDepth=0 from A's maxDepth=1).
    let to_c = call(token_b.clone(), json!({
        "title":"Beyond-Depth","task":"delegate further","idempotency_key":"p1-to-c",
        "bot_id":bot_c,"runtime":"tui","cwd":work.path()
    })).await;
    assert_eq!(to_c.status(), reqwest::StatusCode::FORBIDDEN);
    assert!(to_c.text().await.unwrap().contains("ERR_MAX_DEPTH_EXCEEDED"));
}

#[tokio::test]
async fn main_mode_rejects_readonly_and_stricter_ceiling_on_higher_privilege_main_and_skips_max_children() {
    let s = server().await;
    let http = reqwest::Client::new();

    // Target bot B has high permission ceiling ("bypassPermissions") and a live main session running at "acceptEdits".
    let bot_b = bots(&s, json!({"action":"upsert","bot":{
        "name":"HighPrivB","backend_key":"claude","permission_ceiling":"bypassPermissions"
    }})).await["saved_id"].as_str().unwrap().to_owned();
    let _token_b = register(&s, "session-high-priv-b");
    let pub_b: crate::runtime::Publication = serde_json::from_value(json!({
        "runtime":"dsh","boot_id":"dsh-boot-1",
        "sessions":[{"session_id":"session-high-priv-b","dto":{
            "runtime":"dsh","runtime_session_id":"session-high-priv-b",
            "title":"HighPrivB","backend_key":"claude","status":"idle",
            "permission_mode":"acceptEdits","runtime_online":true
        },"events":[]}]
    })).unwrap();
    s.ctx.runtimes.publish(&s.ctx, pub_b).unwrap();
    bots(&s, json!({"action":"set_main_session","id":bot_b,"session":{"runtime":"dsh","session_id":"session-high-priv-b"}})).await;

    // Bot A defines three main-mode roles targeting Bot B:
    // 1) readOnly: true (requires plan) -> MUST be rejected against acceptEdits main session.
    // 2) permissionCeiling: "default" -> MUST be rejected against acceptEdits main session.
    // 3) permissionCeiling: "bypassPermissions" + maxChildren: 1 -> MUST be allowed repeatedly (maxChildren skipped for main).
    let bot_a = bots(&s, json!({"action":"upsert","bot":{
        "name":"CallerA","backend_key":"claude","permission_ceiling":"bypassPermissions",
        "delegation":{"roles":[
            {"id":"ro-main","name":"RO Main","description":"Read only","targetKind":"bot","botId":bot_b,"botSessionMode":"main","readOnly":true,"enabled":true},
            {"id":"cap-main","name":"Cap Main","description":"Default cap","targetKind":"bot","botId":bot_b,"botSessionMode":"main","permissionCeiling":"default","enabled":true},
            {"id":"ok-main","name":"OK Main","description":"Full cap","targetKind":"bot","botId":bot_b,"botSessionMode":"main","permissionCeiling":"bypassPermissions","maxChildren":1,"enabled":true}
        ]}
    }})).await["saved_id"].as_str().unwrap().to_owned();
    let token_a = register(&s, "session-caller-a");
    bots(&s, json!({"action":"set_main_session","id":bot_a,"session":{"runtime":"dsh","session_id":"session-caller-a"}})).await;

    let call = |args: Value| {
        let http = http.clone();
        let url = format!("{}/api/v1/messaging/session-tools/call", s.url);
        let token = token_a.clone();
        async move {
            http.post(url)
                .bearer_auth(token)
                .json(&json!({"name":"kode_sessions_create","arguments":args}))
                .send()
                .await
                .unwrap()
        }
    };

    // 1) readOnly=true to higher-privilege existing main session -> 403 Forbidden.
    let ro_resp = call(json!({
        "title":"ReadOnly-Audit","task":"inspect only","idempotency_key":"ro-main-1","role_id":"ro-main"
    })).await;
    assert_eq!(ro_resp.status(), reqwest::StatusCode::FORBIDDEN);
    let ro_text = ro_resp.text().await.unwrap();
    assert!(ro_text.contains("read-only") && ro_text.contains("acceptEdits"), "{ro_text}");

    // 2) stricter permissionCeiling="default" to acceptEdits existing main session -> 403 Forbidden.
    let cap_resp = call(json!({
        "title":"Default-Cap","task":"check","idempotency_key":"cap-main-1","role_id":"cap-main"
    })).await;
    assert_eq!(cap_resp.status(), reqwest::StatusCode::FORBIDDEN);
    let cap_text = cap_resp.text().await.unwrap();
    assert!(cap_text.contains("acceptEdits") && cap_text.contains("default"), "{cap_text}");

    // 3) Matching/higher ceiling succeeds and skips maxChildren even if a child link exists under ok-main.
    let ok1: Value = call(json!({
        "title":"Allowed-1","task":"sync 1","idempotency_key":"ok-main-1","role_id":"ok-main"
    })).await.error_for_status().unwrap().json().await.unwrap();
    assert_eq!(ok1["delivered_to_main"], true);
    let ok2: Value = call(json!({
        "title":"Allowed-2","task":"sync 2","idempotency_key":"ok-main-2","role_id":"ok-main"
    })).await.error_for_status().unwrap().json().await.unwrap();
    assert_eq!(ok2["delivered_to_main"], true);
}

#[tokio::test]
async fn concurrent_main_bootstrap_creates_single_session_and_propagates_set_main_and_adopt_errors() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let work = tempfile::tempdir().unwrap();
    let http = reqwest::Client::new();

    // Target bot with NO main_session yet.
    let bot_target = bots(&s, json!({"action":"upsert","bot":{
        "name":"NoMainYet","backend_key":"claude"
    }})).await["saved_id"].as_str().unwrap().to_owned();

    let caller_1 = register(&s, "session-concurrent-c1");
    let caller_2 = register(&s, "session-concurrent-c2");

    let call = |token: String, args: Value| {
        let http = http.clone();
        let url = format!("{}/api/v1/messaging/session-tools/call", s.url);
        async move {
            http.post(url)
                .bearer_auth(token)
                .json(&json!({"name":"kode_sessions_create","arguments":args}))
                .send()
                .await
                .unwrap()
        }
    };

    // Two distinct callers concurrently delegate in main mode to the same unbootstrapped bot.
    let (r1, r2) = tokio::join!(
        call(caller_1.clone(), json!({
            "title":"Boot-1","task":"first message","idempotency_key":"boot-c1",
            "bot_id":bot_target,"bot_session_mode":"main","runtime":"tui","cwd":work.path()
        })),
        call(caller_2.clone(), json!({
            "title":"Boot-2","task":"second message","idempotency_key":"boot-c2",
            "bot_id":bot_target,"bot_session_mode":"main","runtime":"tui","cwd":work.path()
        })),
    );
    let v1: Value = r1.error_for_status().unwrap().json().await.unwrap();
    let v2: Value = r2.error_for_status().unwrap().json().await.unwrap();
    assert_eq!(recorded.lock().creates.len(), 1, "concurrent main bootstrap must create exactly 1 main session");
    assert_eq!(v1["target"]["session_id"], v2["target"]["session_id"], "both callers must deliver to the same main session");
    assert_eq!(v1["delivered_to_main"], true);
    assert_eq!(v2["delivered_to_main"], true);
    assert!(
        (v1["created"] == true && v2["created"] == false)
            || (v1["created"] == false && v2["created"] == true),
        "exactly one caller bootstraps and the other delivers to the bootstrapped main session"
    );

    // P2-6 & P1-4 error propagation:
    // 1) SetMainSession failure (target bot deleted while create_session is in-flight) must propagate 500, never delivered_to_main=true.
    let s_err = server().await;
    let bot_vanish = bots(&s_err, json!({"action":"upsert","bot":{
        "name":"VanishingBot","backend_key":"claude"
    }})).await["saved_id"].as_str().unwrap().to_owned();
    let bot_conflict = bots(&s_err, json!({"action":"upsert","bot":{
        "name":"ConflictTarget","backend_key":"claude"
    }})).await["saved_id"].as_str().unwrap().to_owned();
    let bot_other_main = bots(&s_err, json!({"action":"upsert","bot":{
        "name":"OtherMainOwner","backend_key":"claude"
    }})).await["saved_id"].as_str().unwrap().to_owned();
    let _other_tok = register(&s_err, "existing-main-uuid");
    bots(&s_err, json!({"action":"set_main_session","id":bot_other_main,"session":{"runtime":"gui","session_id":"existing-main-uuid"}})).await;
    let err_caller = register(&s_err, "session-err-caller");

    // Scripted host: deletes bot_vanish on first create (causing SetMainSession to fail),
    // and returns session_uuid="existing-main-uuid" on second create (causing Adopt to fail).
    let empty: Publication =
        serde_json::from_value(json!({"runtime":"gui","boot_id":BOOT,"sessions":[]})).unwrap();
    s_err.ctx.runtimes.publish(&s_err.ctx, empty).unwrap();
    let hub_clone = s_err.hub.clone();
    let ctx_clone = s_err.ctx.clone();
    let vanish_id = bot_vanish.clone();
    let _err_host = tokio::spawn(async move {
        let mut seq = 0u64;
        loop {
            let batch = ctx_clone.runtimes.claim_wait("gui", BOOT, std::time::Duration::from_secs(5)).await.unwrap();
            for command in batch["commands"].as_array().unwrap() {
                seq += 1;
                let native = format!("gui:9:{seq}");
                let mapped = publish_as(&ctx_clone, &native, "claude", "idle", json!([]));
                let mut dto = ctx_clone.runtimes.snapshot(mapped["sessions"][0]["id"].as_u64().unwrap()).unwrap();
                dto["id"] = mapped["sessions"][0]["id"].clone();
                if seq == 1 {
                    let _ = crate::messaging::bots::change(&hub_clone, crate::messaging::bots::Change::Delete { id: vanish_id.clone() });
                } else {
                    dto["session_uuid"] = json!("existing-main-uuid");
                }
                ctx_clone.runtimes.settle("gui", BOOT, command["id"].as_str().unwrap(), json!({"value":dto})).unwrap();
            }
        }
    });

    let set_main_fail = http
        .post(format!("{}/api/v1/messaging/session-tools/call", s_err.url))
        .bearer_auth(&err_caller)
        .json(&json!({"name":"kode_sessions_create","arguments":{
            "title":"SetMain-Fail","task":"trigger failure","idempotency_key":"set-main-fail",
            "bot_id":bot_vanish,"bot_session_mode":"main","runtime":"tui","cwd":work.path()
        }}))
        .send()
        .await
        .unwrap();
    assert_eq!(set_main_fail.status(), reqwest::StatusCode::INTERNAL_SERVER_ERROR);
    assert!(set_main_fail.text().await.unwrap().contains("failed to persist partner main session"));

    let adopt_fail = http
        .post(format!("{}/api/v1/messaging/session-tools/call", s_err.url))
        .bearer_auth(&err_caller)
        .json(&json!({"name":"kode_sessions_create","arguments":{
            "title":"Adopt-Fail","task":"trigger adopt failure","idempotency_key":"adopt-fail",
            "bot_id":bot_conflict,"bot_session_mode":"child","runtime":"tui","cwd":work.path()
        }}))
        .send()
        .await
        .unwrap();
    assert_eq!(adopt_fail.status(), reqwest::StatusCode::INTERNAL_SERVER_ERROR);
    assert!(adopt_fail.text().await.unwrap().contains("failed to adopt child session"));
}

#[tokio::test]
async fn http_sessions_create_route_enforces_all_delegation_guards_and_idempotency() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let work = tempfile::tempdir().unwrap();
    let http = reqwest::Client::new();

    // Mount the actual HTTP `/api/v1/sessions` route backed by the same Ctx & Hub.
    let sessions_router = axum::Router::new()
        .route(
            "/api/v1/sessions",
            axum::routing::post(crate::hosted_sessions::create_session_route),
        )
        .layer(axum::Extension(s.ctx.clone()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let sessions_url = format!("http://{}/api/v1/sessions", listener.local_addr().unwrap());
    let route_task = tokio::spawn(async move { axum::serve(listener, sessions_router).await.unwrap() });

    let bot_b = bots(&s, json!({"action":"upsert","bot":{
        "name":"HTTPTargetB","backend_key":"claude","permission_ceiling":"acceptEdits"
    }})).await["saved_id"].as_str().unwrap().to_owned();
    let bot_c = bots(&s, json!({"action":"upsert","bot":{
        "name":"HTTPTargetC","backend_key":"claude"
    }})).await["saved_id"].as_str().unwrap().to_owned();
    let bot_a = bots(&s, json!({"action":"upsert","bot":{
        "name":"HTTPCallerA","backend_key":"claude","permission_ceiling":"default",
        "delegation":{"roles":[
            {"id":"bot-local-role","name":"LocalBotRole","description":"Bot-scoped role","targetKind":"bot","botId":bot_b,"botSessionMode":"child","maxDepth":1,"readOnly":true,"enabled":true}
        ]}
    }})).await["saved_id"].as_str().unwrap().to_owned();

    let _tok_a = register(&s, "session-http-a");
    let tok_b = register(&s, "session-http-b-main");
    bots(&s, json!({"action":"set_main_session","id":bot_a,"session":{"runtime":"dsh","session_id":"session-http-a"}})).await;
    bots(&s, json!({"action":"set_main_session","id":bot_b,"session":{"runtime":"dsh","session_id":"session-http-b-main"}})).await;

    let post_session = |body: Value| {
        let http = http.clone();
        let url = sessions_url.clone();
        async move { http.post(url).json(&body).send().await.unwrap() }
    };

    // 1) Self-delegation via HTTP route blocked with 400 ERR_SELF_DELEGATION.
    let self_res = post_session(json!({
        "caller_session_id": "session-http-a",
        "bot_id": bot_a,
        "prompt": "self task",
        "runtime": "tui",
        "cwd": work.path()
    })).await;
    assert_eq!(self_res.status(), reqwest::StatusCode::BAD_REQUEST);
    assert!(self_res.text().await.unwrap().contains("ERR_SELF_DELEGATION"));

    // 2) Role resolution prioritizes caller bot's own roles + enforces readOnly permission ceiling (403 on acceptEdits).
    let esc_res = post_session(json!({
        "caller_session_id": "session-http-a",
        "role_id": "bot-local-role",
        "permission_mode": "acceptEdits",
        "prompt": "try escalate",
        "runtime": "tui",
        "cwd": work.path()
    })).await;
    assert_eq!(esc_res.status(), reqwest::StatusCode::FORBIDDEN);

    // 3) Valid bot-scoped role via HTTP route with idempotency_key succeeds, deduplicates retry, and returns 409 on conflict.
    let req_body = json!({
        "caller_session_id": "session-http-a",
        "role_id": "bot-local-role",
        "idempotency_key": "http-idem-1",
        "title": "HTTP-Child-Audit",
        "prompt": "inspect code",
        "runtime": "tui",
        "cwd": work.path()
    });
    let created_1: Value = post_session(req_body.clone()).await.error_for_status().unwrap().json().await.unwrap();
    assert_eq!(created_1["created"], true);
    assert_eq!(created_1["role_id"], "bot-local-role");
    assert_eq!(created_1["permission_mode"], "plan");
    assert_eq!(created_1["roleReadOnly"], true);
    assert_eq!(recorded.lock().creates.len(), 1);

    // Same idempotency_key + same params -> identical cached response, no duplicate spawn.
    let created_retry: Value = post_session(req_body).await.error_for_status().unwrap().json().await.unwrap();
    assert_eq!(created_retry, created_1);
    assert_eq!(recorded.lock().creates.len(), 1);

    // Same idempotency_key + different params -> 409 Conflict.
    let conflict = post_session(json!({
        "caller_session_id": "session-http-a",
        "role_id": "bot-local-role",
        "idempotency_key": "http-idem-1",
        "title": "Different-Title",
        "prompt": "different prompt",
        "runtime": "tui",
        "cwd": work.path()
    })).await;
    assert_eq!(conflict.status(), reqwest::StatusCode::CONFLICT);

    // 4) From the child session created with maxDepth=1:
    //    - delegating back to A -> 400 ERR_DELEGATION_CYCLE
    //    - delegating forward to C -> 403 ERR_MAX_DEPTH_EXCEEDED
    let child_sid = created_1["target"]["session_id"].as_str().unwrap().to_owned();
    let cycle_res = post_session(json!({
        "caller_session_id": child_sid,
        "bot_id": bot_a,
        "prompt": "back to A",
        "runtime": "tui",
        "cwd": work.path()
    })).await;
    assert_eq!(cycle_res.status(), reqwest::StatusCode::BAD_REQUEST);
    assert!(cycle_res.text().await.unwrap().contains("ERR_DELEGATION_CYCLE"));

    let depth_res = post_session(json!({
        "caller_session_id": child_sid,
        "bot_id": bot_c,
        "prompt": "too deep",
        "runtime": "tui",
        "cwd": work.path()
    })).await;
    assert_eq!(depth_res.status(), reqwest::StatusCode::FORBIDDEN);
    assert!(depth_res.text().await.unwrap().contains("ERR_MAX_DEPTH_EXCEEDED"));

    // 5) Main-mode delivery via HTTP route uses the durable message queue (NOT command_direct) and enforces permission_ceiling.
    //    Caller A has permission_ceiling="default" while Bot B's main runs at default ceiling="acceptEdits" -> rejected with 403!
    let main_blocked = post_session(json!({
        "caller_session_id": "session-http-a",
        "bot_id": bot_b,
        "bot_session_mode": "main",
        "prompt": "should not escalate into acceptEdits main"
    })).await;
    assert_eq!(main_blocked.status(), reqwest::StatusCode::FORBIDDEN);

    //    When Bot B's ceiling matches caller (update Bot B ceiling to "default"), main delivery queues a real message.
    bots(&s, json!({"action":"upsert","bot":{"id":bot_b,"name":"HTTPTargetB","backend_key":"claude","permission_ceiling":"default"}})).await;
    let main_ok: Value = post_session(json!({
        "caller_session_id": "session-http-a",
        "bot_id": bot_b,
        "bot_session_mode": "main",
        "idempotency_key": "http-main-queue-1",
        "title": "Queue-Check",
        "prompt": "queued via hub.send"
    })).await.error_for_status().unwrap().json().await.unwrap();
    assert_eq!(main_ok["delivered_to_main"], true);
    let msg_id = main_ok["message_id"].as_str().unwrap();
    let queued_msg = get(&s, &tok_b, &format!("messages/{msg_id}")).await;
    assert!(queued_msg["content"].as_str().unwrap().contains("queued via hub.send"));
    assert!(recorded.lock().inputs.is_empty(), "must use message queue, never command_direct");

    route_task.abort();
}
