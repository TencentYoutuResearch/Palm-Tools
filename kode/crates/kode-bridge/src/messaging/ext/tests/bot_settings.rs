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
