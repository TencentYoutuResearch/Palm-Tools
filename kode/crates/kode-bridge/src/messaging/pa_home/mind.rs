use super::*;
use crate::messaging::{bots, pa_local};
use kode_relay_protocol::{PaRevisionLifecycle, PaRevisionRecord};
use std::collections::BTreeSet;

const FILES: [&str; 2] = ["SOP.md", "MEMORY.md"];

pub(crate) async fn api(
    Extension(ctx): Extension<Arc<Ctx>>,
    body: Option<Json<Value>>,
) -> Result<Json<Value>> {
    let hub = ctx.node_hub.lock().upgrade().ok_or_else(|| io("Messaging unavailable"))?;
    let _gate = hub.ext.approval_gate.lock();
    let dir = ensure_pa_home(&hub)?;
    let force = body.is_some_and(|Json(value)| value["force"] == true);
    let result = bootstrap_at(&hub, &dir, force)?;
    if result.is_some() {
        sync_rules(&dir, &hub)?;
        crate::cloud_sync::CloudSyncManager::notify_pa_changed(&ctx);
    }
    Ok(Json(json!({"revision": result})))
}

fn snapshot(dir: &Path) -> Result<Value> {
    let mut output = json!({});
    for name in FILES {
        output[name] = json!(bot_prompt::read_safe_rule_file(dir, dir, name).map_err(io)?);
    }
    Ok(output)
}

fn write_value(dir: &Path, name: &str, value: &Value) -> Result<()> {
    if let Some(text) = value.as_str() {
        return write(dir, name, text);
    }
    let path = dir.join(name);
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(io(error)),
    }
}

pub(in crate::messaging) fn restore(dir: &Path, expected: &Value, desired: &Value) -> Result<()> {
    let current = snapshot(dir)?;
    for name in FILES {
        if expected[name] != desired[name] && current[name] != expected[name] && current[name] != desired[name] {
            return Err(Error(StatusCode::CONFLICT, format!("{name} changed after bootstrap")));
        }
    }
    for name in FILES {
        if expected[name] != desired[name] && current[name] != desired[name] {
            if let Err(error) = write_value(dir, name, &desired[name]) {
                for previous in FILES.into_iter().take_while(|entry| *entry != name) {
                    if expected[previous] != desired[previous] {
                        write_value(dir, previous, &current[previous])?;
                    }
                }
                return Err(error);
            }
        }
    }
    Ok(())
}

fn private_text(profile: &kode_relay_protocol::PaCognitiveProfile, text: &str) -> bool {
    profile.private_scopes.iter().any(|scope| {
        scope.pa_private && !scope.scope_id.is_empty() && text.contains(&scope.scope_id)
    })
}

fn collect(hub: &Hub) -> Result<BTreeSet<String>> {
    let Some(profile) = pa_local::routing_profile(&hub.store) else { return Ok(BTreeSet::new()) };
    let mut rules = BTreeSet::new();
    let handle = hub.memory.lock().clone();
    if let Some(handle) = handle {
        if let Ok(memory) = handle.store.try_lock() {
            for hit in memory.list_recent(Some("shared"), u64::MAX).map_err(io)? {
                if !matches!(hit.kind.as_str(), "invariant" | "preference") || hit.confidence < 0.85
                    || hit.tags.iter().any(|tag| tag == "auto_digest")
                {
                    continue;
                }
                let Ok(fact) = memory.read(&hit.id) else { continue };
                if fact.meta.host_local || fact.meta.deprecated || private_text(&profile, &fact.body)
                    || fact.meta.session.as_deref().is_some_and(|id| {
                        pa_local::is_incognito(id) || pa_local::private(&profile, id, id, "")
                    })
                {
                    continue;
                }
                let rule = fact.body.split_whitespace().collect::<Vec<_>>().join(" ");
                if !rule.is_empty() && !rule.contains(['?', '？']) {
                    rules.insert(rule.chars().take(500).collect());
                }
            }
        }
    }
    let (_, roster) = bots::roster(hub).map_err(io)?;
    let root = roster.root();
    for bot in &roster.bots {
        let home = bot.workspace(&root);
        let Some(canonical) = home.canonicalize().ok().filter(|path| *path == home) else { continue };
        if pa_local::private(&profile, "", "", canonical.to_str().unwrap_or("")) {
            continue;
        }
        if !fs::symlink_metadata(home.join("MEMORY.md")).is_ok_and(|meta| meta.is_file() && meta.len() <= 1024 * 1024) {
            continue;
        }
        let Some(body) = bot_prompt::read_safe_rule_file(&home, &canonical, "MEMORY.md").ok().flatten() else { continue };
        for rule in body.lines().map(str::trim).filter_map(|line| line.strip_prefix("- ")) {
            if ["用户红线", "用户明确要求"].iter().any(|prefix| rule.starts_with(*prefix))
                && !private_text(&profile, rule)
            {
                rules.insert(rule.chars().take(500).collect());
            }
        }
    }
    Ok(rules)
}

pub(super) fn bootstrap_at(hub: &Hub, dir: &Path, force: bool) -> Result<Option<PaRevisionRecord>> {
    let before = snapshot(dir)?;
    let empty = |name: &str| before[name].as_str().unwrap_or("").lines()
        .all(|line| line.trim().is_empty() || line.trim_start().starts_with('#'));
    if !force && !FILES.into_iter().any(empty) {
        return Ok(None);
    }
    let rules = collect(hub)?;
    if rules.is_empty() {
        return Ok(None);
    }
    let mut after = before.clone();
    for (name, header) in [("SOP.md", "# 场景 → 用户原因 (Why) → 替身判断与验收 SOP"), ("MEMORY.md", "# 长期经验与决策偏好索引")] {
        if !force && !empty(name) {
            continue;
        }
        let current = before[name].as_str().unwrap_or(header);
        let mut text = format!("{}\n", current.trim_end());
        let count = current.lines().filter(|line| line.split_once(". ").is_some_and(|(n, _)| n.parse::<usize>().is_ok())).count();
        for (index, rule) in rules.iter().filter(|rule| !current.contains(rule.as_str())).take(100).enumerate() {
            if name == "SOP.md" {
                text.push_str(&format!("{}. {rule}\n", count + index + 1));
            } else {
                text.push_str(&format!("- {rule}\n"));
            }
        }
        after[name] = json!(text);
    }
    if after == before {
        return Ok(None);
    }
    let id = format!("mind-bootstrap-{}", uuid::Uuid::new_v4().simple());
    let mut revision = ext::proposals::trial(hub, &id, "mind_bootstrap", "pa", before.clone())?;
    revision.payload = after.clone();
    revision.lifecycle = PaRevisionLifecycle::Validated;
    restore(dir, &before, &after)?;
    if let Err(error) = ext::proposals::save_revision(hub, &revision) {
        restore(dir, &after, &before)?;
        return Err(error);
    }
    Ok(Some(revision))
}

pub(in crate::messaging) fn distill_event(hub: &Hub, event_id: &str, note: &str) -> Result<()> {
    persist_note(hub, event_id, "用户纠偏", note, None)
}

pub(crate) fn distill_preference(hub: &Hub, fact: &kode_memory::store::PendingFact) {
    let meta = &fact.meta;
    if meta.kind != kode_memory::fact::Kind::Preference || meta.confidence < 0.85
        || meta.scope != "shared" || meta.host_local || meta.deprecated
        || meta.tags.iter().any(|tag| tag == "auto_digest") || fact.body.contains(['?', '？'])
    {
        return;
    }
    if let Err(error) = persist_note(hub, &meta.id, "用户偏好", &fact.body, meta.session.as_deref()) {
        tracing::warn!(?error, "Approved preference could not update PA memory");
    }
}

fn persist_note(hub: &Hub, event_id: &str, label: &str, note: &str, session: Option<&str>) -> Result<()> {
    revise(hub, "MEMORY.md", event_id, label, &format!("{label}：{note}"), None, session, None)
}

pub(in crate::messaging) fn revise(
    hub: &Hub, name: &str, event_id: &str, reason: &str, note: &str,
    replace_rule: Option<&str>, session: Option<&str>, workspace: Option<&str>,
) -> Result<()> {
    if !FILES.contains(&name) {
        return Err(bad("Only SOP.md and MEMORY.md can be revised"));
    }
    let _gate = hub.ext.approval_gate.lock();
    if session.is_some_and(|id| {
        let routing = super::super::memory_routing::Routing::new(hub, &crate::resolve_memory_root());
        pa_local::private_host_session(hub, &routing.session_aliases(id),
            workspace.or_else(|| routing.session_workspace(id)).unwrap_or(""))
    }) || pa_local::routing_profile(&hub.store).is_some_and(|p| private_text(&p, note) || private_text(&p, reason)) {
        return Ok(());
    }
    let dir = ensure_pa_home(hub)?;
    let before = snapshot(&dir)?;
    let current = before[name].as_str().unwrap_or("# 长期经验与决策偏好索引");
    let note = note.split_whitespace().collect::<Vec<_>>().join(" ");
    let normalized = |s: &str| s.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect::<String>();
    let key = normalized(&note);
    if key.is_empty() || current.lines().any(|line| {
        let body = line.strip_prefix("- ").or_else(|| line.split_once(". ").and_then(|(n, body)| n.parse::<usize>().ok().map(|_| body)));
        body.is_some_and(|body| normalized(body) == key)
    }) {
        return Ok(());
    }
    let id = format!("mind-distill-{event_id}");
    if hub.ext.store.state(&format!("{}{id}", ext::proposals::REVISION_PREFIX))?.is_some() {
        return Ok(());
    }
    let mut after = before.clone();
    let prefix = if name == "SOP.md" {
        let max = current.lines().filter_map(|line| line.split_once(". ")?.0.parse::<u64>().ok()).max().unwrap_or(0);
        format!("{}. ", max.saturating_add(1))
    } else {
        "- ".into()
    };
    let text = if let Some(expected) = replace_rule {
        let mut matched = 0;
        let mut text = String::new();
        for line in current.split_inclusive('\n') {
            let body = line.trim_end_matches('\n');
            let marker = body.strip_prefix("- ").map(|_| "- ").or_else(|| {
                let (n, _) = body.split_once(". ")?;
                n.parse::<u64>().ok().map(|_| &body[..n.len() + 2])
            });
            if let Some(marker) = marker.filter(|marker| &body[marker.len()..] == expected) {
                matched += 1;
                text.push_str(marker);
                text.push_str(&note);
                text.push('\n');
            } else {
                text.push_str(line);
            }
        }
        if matched != 1 {
            return Err(Error(StatusCode::CONFLICT, "Expected one matching rule to update".into()));
        }
        text
    } else {
        format!("{}\n{prefix}{note}\n", current.trim_end())
    };
    if !kode_relay_protocol::valid_pa_content(name, &text) {
        return Err(bad("Invalid mind document content"));
    }
    after[name] = json!(text);
    let mut revision = ext::proposals::trial(hub, &id, "mind_distill", "*", before.clone())?;
    after["event"] = json!({"source":event_id,"session":session,"reason":reason});
    revision.payload = after.clone();
    ext::proposals::save_revision(hub, &revision)?;
    if let Err(error) = restore(&dir, &before, &after) {
        revision.lifecycle = PaRevisionLifecycle::Reverted;
        ext::proposals::save_revision(hub, &revision)?;
        return Err(error);
    }
    sync_rules(&dir, hub)?;
    if let Some(ctx) = hub.ctx.upgrade() {
        crate::cloud_sync::CloudSyncManager::notify_pa_changed(&ctx);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn incognito_delivery_cannot_write_mind_documents() {
        let tmp = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "mind".into());
        let hub = Hub::open_with_agent_home(
            crate::messaging::Config {
                node_id: "mind".into(), database: tmp.path().join("db"), peers: vec![],
            },
            &ctx,
            tmp.path().join("agent"),
        ).unwrap();
        let dir = ensure_pa_home(&hub).unwrap();
        let before = snapshot(&dir).unwrap();
        let _privacy_guard = pa_local::INCOGNITO_TEST_LOCK.lock().await;
        let private = "mind-test-private-session";
        let runtime = u64::MAX - 119;
        pa_local::register_incognito(runtime, Some(private));
        pa_local::experience::delivery_experience(&hub, &[private], "private-task", "pass",
            &json!({"rework_round": 1, "experience_category":"test"}), "tests passed").unwrap();
        let closed = pa_local::close_incognito(Extension(ctx), axum::extract::Path(runtime)).await.unwrap();
        assert_eq!(closed.0["closed"], true);
        assert!(!pa_local::is_incognito(private));
        assert_eq!(snapshot(&dir).unwrap(), before);
        assert!(hub.ext.store.states_with_prefix(ext::proposals::REVISION_PREFIX).unwrap().is_empty());
    }

    #[tokio::test]
    async fn pa_mind_bootstrap_records_and_restores_both_documents() {
        let tmp = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "mind".into());
        let hub = Hub::open_with_agent_home(
            crate::messaging::Config {
                node_id: "mind".into(), database: tmp.path().join("db"), peers: vec![],
            },
            &ctx,
            tmp.path().join("agent"),
        ).unwrap();
        let root = tmp.path().canonicalize().unwrap().join("bots");
        bots::change(&hub, bots::Change::SetRoot { root: Some(root.to_string_lossy().into()) }).unwrap();
        let id = bots::change_request(&hub, json!({
            "action":"upsert","bot":{"name":"Tester","backend_key":"claude"}
        })).await.unwrap().saved_id.unwrap();
        let _gate = hub.ext.approval_gate.lock();
        let dir = ensure_pa_home(&hub).unwrap();
        let prior = snapshot(&dir).unwrap();
        let home = root.join(id);
        fs::create_dir_all(&home).unwrap();
        fs::write(home.join("MEMORY.md"), "- 用户红线：发布前先核对测试证据。\n").unwrap();
        let vault = tmp.path().join("memory");
        let mut memory = kode_memory::store::MemoryStore::open(&vault).unwrap();
        use kode_memory::{fact::{Kind, Scope}, store::{ProposeResult, Verdict}};
        let ProposeResult::Accepted { id } = memory.propose(
            "owner", None, Scope::Shared, "Validate workspace scope before dispatch.",
            vec![], None, Some(0.95), None, false, Some(Kind::Preference), None,
        ).unwrap() else { panic!("preference was not accepted") };
        memory.review(&id, Verdict::Approve).unwrap();
        *hub.memory.lock() = Some(Arc::new(crate::MemoryHandle {
            root: vault.clone(), store: tokio::sync::Mutex::new(memory),
            budget: tokio::sync::Mutex::new(kode_memory::budget::BudgetStore::open(vault).unwrap()),
        }));
        let revision = bootstrap_at(&hub, &dir, false).unwrap().unwrap();
        assert_eq!(revision.kind, "mind_bootstrap");
        for name in FILES {
            let text = read(&dir, name).unwrap();
            assert!(text.contains("发布前先核对测试证据"));
            assert!(text.contains("Validate workspace scope before dispatch"));
        }
        assert!(bootstrap_at(&hub, &dir, false).unwrap().is_none());
        drop(_gate);
        ext::proposals::revert_revision(&hub, &revision.revision_id).unwrap();
        assert_eq!(snapshot(&dir).unwrap(), prior);
    }
}
