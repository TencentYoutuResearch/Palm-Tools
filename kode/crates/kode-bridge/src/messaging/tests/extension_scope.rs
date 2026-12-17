use super::*;
use std::fs;

#[tokio::test]
async fn extension_scope_reconciles_links_launch_watch_conflicts_and_deletion() {
    let s = server("scope", vec![]).await;
    let hub = &s.hub;
    let ext = &hub.extensions;
    let root = s._root.path().join("bots");
    bots::change(
        hub,
        bots::Change::SetRoot {
            root: Some(root.to_str().unwrap().into()),
        },
    )
    .unwrap();
    let bot = serde_json::from_value(json!({"name":"Partner","backend_key":"claude",
        "skills":[{"slug":"hello","source":"local","name":"hello"}]}))
    .unwrap();
    let roster = bots::change(hub, bots::Change::Upsert { bot }).unwrap();
    let id = &roster.bots[0].id;
    let source = s._root.path().join("source");
    for name in ["one", "two"] {
        let package = source.join(name);
        fs::create_dir_all(package.join(".claude-plugin")).unwrap();
        fs::write(
            package.join(".claude-plugin/plugin.json"),
            json!({"name":name}).to_string(),
        )
        .unwrap();
        fs::create_dir_all(package.join("skills/hello")).unwrap();
        fs::write(package.join("skills/hello/SKILL.md"), "hello").unwrap();
    }
    let change = |input| ext.change(hub, input).unwrap();
    change(
        json!({"action":"save-source","source":{"id":"team","kind":"local","location":source,
        "targets":["dsh","claude","codex","cursor","codebuddy","tcodex","tclaude"]}}),
    );
    let initial = change(json!({"action":"sync-source","id":"team"}));
    assert_eq!(initial["sources"][0]["installScope"]["mode"], "all");
    let launch = |bot, child| {
        extensions::launch_args_for_bot(hub, &json!({"type":"claude"}), bot, child).unwrap()
    };
    assert_eq!(launch(None, false).len(), 4);
    let dir = ext.home.join(".claude/skills");
    fs::write(dir.join("team--foreign"), "keep").unwrap();
    let scoped = change(json!({"action":"set-source-scope","id":"team",
        "installScope":{"mode":"selected","botIds":[id,id],"includeNonBot":true}}));
    let row = &scoped["sources"][0];
    assert_eq!(row["scope"], "bots");
    assert_eq!(row["botIds"], json!([id]));
    assert_eq!(row["installScope"]["includeNonBot"], false);
    assert_eq!(row["stagedSkills"].as_array().unwrap().len(), 2);
    assert_eq!(row["links"], json!([]));
    for link in initial["sources"][0]["links"].as_array().unwrap() {
        assert!(fs::symlink_metadata(link["path"].as_str().unwrap()).is_err());
    }
    assert!(dir.join("team--foreign").is_file());
    assert!(launch(None, false).is_empty());
    assert!(launch(Some("other"), false).is_empty());
    assert!(launch(Some(id), true).is_empty());
    assert_eq!(launch(Some(id), false).len(), 4);
    assert!(extensions::scope::watch_needs_overlay(hub, id).unwrap());
    change(
        json!({"action":"set-package-scope","id":"team","packageKey":"one","scope":"global","botIds":[]}),
    );
    assert_eq!(launch(None, false).len(), 2);
    assert!(dir.join("team--one--skills--hello").is_symlink());
    assert!(!dir.join("team--two--skills--hello").is_symlink());
    let view = change(
        json!({"action":"set-package-scope","id":"team","packageKey":"two",
        "scope":"bots","botIds":[id],"inheritToChildren":true}),
    );
    assert_eq!(
        view["sources"][0]["packages"][1]["installScope"]["inheritToChildren"],
        true
    );
    assert_eq!(launch(Some(id), true).len(), 4);
    assert_eq!(launch(None, true).len(), 2);
    assert!(ext
        .change(
            hub,
            json!({"action":"set-source-scope","id":"team","botIds":["unknown"]})
        )
        .is_err());
    let copy = root.join(id).join(".kode/skills/hello");
    fs::create_dir_all(&copy).unwrap();
    fs::write(copy.join("SKILL.md"), "backup").unwrap();
    let link = root.join(id).join(".agents/skills/hello");
    fs::create_dir_all(link.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(&copy, &link).unwrap();
    assert!(!view["conflicts"].as_array().unwrap().is_empty());
    let resolved = change(
        json!({"action":"resolve-skill-conflict","sourceId":"team","botId":id,
        "skillSlug":"hello","strategy":"prefer-plugin","packageKey":"two"}),
    );
    assert_eq!(resolved["conflicts"], json!([]));
    assert!(!link.is_symlink() && !copy.exists());
    assert_eq!(fs::read_dir(copy.parent().unwrap()).unwrap().count(), 1);
    let runtime = ext.home.join(".kode/bots-runtime").join(id);
    fs::create_dir_all(&runtime).unwrap();
    bots::change(hub, bots::Change::Delete { id: id.clone() }).unwrap();
    assert!(!runtime.exists());
    let view = ext.view(hub).unwrap();
    let row = &view["sources"][0];
    assert_eq!(row["installScope"]["botIds"], json!([]));
    assert_eq!(row["packageScopes"]["two"]["botIds"], json!([]));
    assert_eq!(launch(Some(id), false).len(), 2);
    change(
        json!({"action":"set-package-scope","id":"team","packageKey":"two","installScope":null}),
    );
    change(json!({"action":"set-source-scope","id":"team","mode":"all"}));
    assert_eq!(launch(None, false).len(), 4);
    assert!(dir.join("team--two--skills--hello").is_symlink());
}

#[tokio::test]
async fn extension_scope_new_selected_source_never_materializes_global_directories() {
    let s = server("scope-new", vec![]).await;
    let ext = &s.hub.extensions;
    let source = s._root.path().join("source");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("SKILL.md"), "hello").unwrap();
    let targets = extension_files::TARGETS
        .iter()
        .map(|row| row.0)
        .collect::<Vec<_>>();
    ext.change(
        &s.hub,
        json!({"action":"save-source","source":{"id":"team","kind":"local",
        "location":source,"targets":targets,"installScope":{"mode":"selected","botIds":[]}}}),
    )
    .unwrap();
    let view = ext
        .change(&s.hub, json!({"action":"sync-source","id":"team"}))
        .unwrap();
    assert_eq!(view["sources"][0]["stagedSkills"][0]["name"], "package");
    for (_, path) in extension_files::TARGETS {
        assert!(!ext.home.join(path).exists());
    }
    let updated = ext
        .change(
            &s.hub,
            json!({"action":"set-package-scope","id":"team","scope":"global","packageKey":"."}),
        )
        .unwrap();
    assert_eq!(updated["sources"][0]["scope"], "global");
    assert!(ext.home.join(".agents/skills/team--package").is_symlink());
}

#[tokio::test]
async fn extension_scope_mcp_falls_back_to_authorized_partner_but_never_another_partner() {
    let s = server_with_config("scope-mcp", vec![], fixture_agent_config(&["claude"])).await;
    let ext = &s.hub.extensions;
    let add = |name| {
        let bot = serde_json::from_value(json!({"name":name,"backend_key":"claude"})).unwrap();
        bots::change(&s.hub, bots::Change::Upsert { bot })
            .unwrap()
            .bots
            .last()
            .unwrap()
            .id
            .clone()
    };
    let owner = add("Owner");
    let other = add("Other");
    let source = s._root.path().join("source");
    fs::create_dir_all(source.join(".claude-plugin")).unwrap();
    fs::write(
        source.join(".claude-plugin/plugin.json"),
        r#"{"name":"sample"}"#,
    )
    .unwrap();
    fs::write(
        source.join(".mcp.json"),
        r#"{"mcpServers":{"test":{"command":"/bin/true"}}}"#,
    )
    .unwrap();
    ext.change(&s.hub, json!({"action":"save-source","source":{"id":"team","kind":"local",
        "location":source,"targets":["claude"],"packageScopes":{".":{"installScope":{"mode":"selected","botIds":[owner]}}}}})).unwrap();
    let view = ext
        .change(&s.hub, json!({"action":"sync-source","id":"team"}))
        .unwrap();
    let profile = view["profileTargets"]
        .as_object()
        .unwrap()
        .iter()
        .find(|(_, v)| *v == "claude")
        .unwrap()
        .0;
    let mut input = json!({"action":"mcp-status","id":"team","profileId":profile,"packageKey":"."});
    let rows = extension_auth::execute(&s.hub, &input).await.unwrap();
    assert_eq!(rows["rows"][0]["status"], "not-required");
    input["botId"] = json!(other);
    assert!(extension_auth::execute(&s.hub, &input).await.is_err());
    input["action"] = json!("mcp-login");
    input["name"] = json!("test");
    assert!(extension_auth::execute(&s.hub, &input).await.is_err());
    input["botId"] = json!(owner);
    assert!(extension_auth::execute(&s.hub, &input).await.is_ok());
}

#[test]
fn remove_codex_plugins_ignores_missing_marketplace_when_already_removed() {
    let root = tempfile::tempdir().unwrap();
    let bin = root.path().join("bin");
    fs::create_dir_all(&bin).unwrap();
    let cli = bin.join("tcodex");
    fs::write(
        &cli,
        "#!/bin/sh\necho 'Error: marketplace `kode-palm-device-toolkit` is not configured or installed' >&2\nexit 1\n",
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&cli, fs::Permissions::from_mode(0o755)).unwrap();
    }
    let mut source = json!({
        "codexInstalled": ["palm-device-toolkit@kode-palm-device-toolkit"],
        "codexMarketplace": "kode-palm-device-toolkit",
    });
    extension_files::remove_codex_plugins(root.path(), cli.to_str().unwrap(), &mut source).unwrap();
    assert_eq!(source["codexInstalled"], json!([]));
    assert!(source.get("codexMarketplace").is_none());
}

#[test]
fn remove_codex_plugins_only_accepts_the_expected_missing_entry() {
    use std::os::unix::fs::PermissionsExt;

    let root = tempfile::tempdir().unwrap();
    let cli = root.path().join("tcodex");
    let remove = |source: &mut Value| {
        extension_files::remove_codex_plugins(root.path(), cli.to_str().unwrap(), source)
    };
    let original = json!({"codexInstalled":["sample@kode-team"],"codexMarketplace":"kode-team"});
    let mut source = original.clone();
    assert!(
        remove(&mut source).is_err(),
        "missing CLI is not a missing plugin"
    );
    for message in [
        "config file not found",
        "authentication is not configured",
        "dependency not installed",
        "plugin `other@kode-team` is not installed",
        "marketplace `kode-other` is not configured or installed",
        "plugin `sample@kode-team` not found: permission denied",
        "marketplace `kode-team` is not configured or installed\nerror writing config",
    ] {
        fs::write(
            &cli,
            format!("#!/bin/sh\necho 'Error: {message}' >&2\nexit 1\n"),
        )
        .unwrap();
        fs::set_permissions(&cli, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(remove(&mut source).is_err(), "{message}");
        assert_eq!(source, original);
    }
    fs::write(
        &cli,
        "#!/bin/sh\necho 'Error: plugin `sample@kode-team` is not installed' >&2\nexit 1\n",
    )
    .unwrap();
    assert!(
        remove(&mut source).is_err(),
        "plugin error cannot clear the marketplace"
    );
    assert_eq!(
        source,
        json!({"codexInstalled":[],"codexMarketplace":"kode-team"})
    );
}

#[tokio::test]
async fn bots_delete_warns_only_for_failed_cleanup_after_committing_roster_and_scope() {
    let s = server("bots-cleanup", vec![]).await;
    let client = reqwest::Client::new();
    let delete = |id: &str| {
        client
            .post(format!("{}/api/v1/messaging/workbench/bots", s.url))
            .bearer_auth("admin-test")
            .json(&json!({"action":"delete","id":id}))
            .send()
    };
    for obstructed in [true, false] {
        let bot = serde_json::from_value(json!({"name":"Partner","backend_key":"claude"})).unwrap();
        let roster = bots::change(&s.hub, bots::Change::Upsert { bot }).unwrap();
        let id = &roster.bots[0].id;
        let ext = &s.hub.extensions;
        ext.change(&s.hub, json!({"action":"save-source","source":{"id":"team","kind":"local",
            "location":s._root.path(),"targets":["claude"],"installScope":{"mode":"selected","botIds":[id]}}})).unwrap();
        let runtime = extensions::scope::runtime(&ext.home, id).unwrap();
        if obstructed {
            fs::create_dir_all(runtime.parent().unwrap()).unwrap();
            fs::write(&runtime, "not a directory").unwrap();
        }
        let response: Value = delete(id)
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(response["bots"], json!([]));
        assert!(bots::roster(&s.hub).unwrap().1.bots.is_empty());
        assert_eq!(
            ext.view(&s.hub).unwrap()["sources"][0]["installScope"]["botIds"],
            json!([])
        );
        if obstructed {
            assert_eq!(
                response["warnings"][0]["code"],
                "bot_runtime_cleanup_failed"
            );
            assert_eq!(response["warnings"][0]["botId"], *id);
            assert!(runtime.is_file());
        } else {
            assert!(response.get("warnings").is_none());
        }
        assert_eq!(delete(id).await.unwrap().status(), 400);
    }
}
