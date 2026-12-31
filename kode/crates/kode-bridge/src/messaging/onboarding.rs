//! Commit the roster, role catalog, workspace and completion flag together.
use super::{agent_authority, bots, delegation_roles as roles, workspaces, Hub};
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};

pub(super) const MODES: &[&str] = &["office","code","game","video"];
pub(super) fn role_templates() -> Vec<Value> {
    MODES.iter().flat_map(|mode| (0..3).map(move |slot| {
        json!({"id":format!("setup-{mode}-{slot}"),"mode":mode,
            "role":if slot==2 {"coordinator"} else {"specialist"},
            "delegates_to":if slot==2 {vec![format!("setup-{mode}-0"),format!("setup-{mode}-1")]} else {vec![]}})
    })).collect()
}
const KEY: &str = "onboarding";

pub(super) fn run(hub: &Hub, body: Value) -> Result<Value> {
    let _gate = hub.gate.lock();
    let state = hub.store.document(KEY)?;
    let (revision, mut roster) = bots::roster(hub)?;
    let catalog = workspaces::ensure(hub)?;
    let rows = catalog["value"]["tables"]["workspaces"]
        .as_object()
        .context("workspace catalog unavailable")?;
    if body["action"] == "onboarding_status" {
        return Ok(
            json!({"onboardingCompleted": state["value"]["onboardingCompleted"] == true,
            "hasBots": !roster.bots.is_empty(), "hasWorkspaces": !rows.is_empty()}),
        );
    }
    let mut edits = vec![(
        KEY,
        state["revision"].as_u64().unwrap_or_default(),
        json!({"onboardingCompleted":true}),
    )];
    if body["mode"] != "skip" {
        ensure!(
            agent_authority::node(hub)?.is_none(),
            "Create a team on the controlling host"
        );
        let mode = body["mode"].as_str().context("missing mode")?;
        ensure!(
            MODES.contains(&mode),
            "invalid mode"
        );
        let members = body["members"]
            .as_array()
            .filter(|m| m.len() == 3)
            .context("expected three partners")?;
        let workspace = if rows.is_empty() {
            let path = body["fallback"].as_str().context("missing workspace")?;
            let path = workspaces::canonical(path)?;
            if let Some((rev, value)) =
                workspaces::prepare_registration(hub, std::slice::from_ref(&path), Some("Kode"))?
            {
                edits.push(("workspaces", rev, value));
            }
            path
        } else {
            catalog["value"]["global"]["workspaceIds"]
                .as_array()
                .context("invalid catalog")?
                .iter()
                .filter_map(|id| rows.get(id.as_str()?)?["path"].as_str())
                .find_map(|p| workspaces::canonical(p).ok())
                .context("Choose an available workspace")?
        };
        let doc = hub.store.document(roles::KEY)?;
        let mut global = roles::all(&doc)?;
        let mut children = vec![];
        for (i, item) in members.iter().enumerate() {
            let key = format!("setup-{mode}-{i}");
            let bot = if let Some(existing) = roster
                .bots
                .iter()
                .find(|b| b.template.as_ref() == Some(&key))
            {
                existing.clone()
            } else {
                let mut value = json!({"name":item["name"],"persona":item["persona"],"template":key,
                    "backend_key":item["backend_key"],"model":item["model"],"workspaces":[workspace],
                    "auto_workspace_binding":false,"outbound":"draft"});
                if i == 2 {
                    value["delegation"] = json!({"enabled":true,"roles":children});
                }
                bots::apply(
                    &mut roster,
                    bots::Change::Upsert {
                        bot: serde_json::from_value(value)?,
                    },
                    crate::now_ms(),
                )?;
                roster.bots.last().context("partner unavailable")?.clone()
            };
            let role: roles::Role =
                serde_json::from_value(json!({"id":key,"targetKind":"bot","botId":bot.id,
                "name":bot.name,"description":item["persona"],"enabled":true}))?;
            roles::validate_bot_references(std::slice::from_ref(&role), &roster, None, None)?;
            if i < 2 {
                children.push(role.clone());
            }
            if let Some(old) = global.iter().find(|r| r.id == key) {
                ensure!(old.bot_id == role.bot_id, "role name already in use");
            } else {
                global.push(role);
            }
        }
        roles::validate_roles(&global)?;
        edits.push((bots::DOCUMENT, revision, serde_json::to_value(roster)?));
        edits.push((
            roles::KEY,
            doc["revision"].as_u64().unwrap_or_default(),
            json!({"version":1,"roles":global}),
        ));
    }
    hub.store.save_documents(edits)?;
    Ok(json!({"onboardingCompleted":true}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn team_is_atomic_ordered_and_repeatable() {
        let dir = tempfile::tempdir().unwrap();
        let ctx =
            crate::build_test_ctx(kode_core::config::Config::default(), "fixture-admin".into());
        let hub = Hub::open(
            super::super::Config {
                node_id: "local".into(),
                database: dir.path().join("control.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        hub.store.save_document("workspaces",0,json!({"version":2,"tables":{"workspaces":{}},"global":{"initialized":true,"workspaceIds":[],"archivedSessionIds":[],"pinnedSessionIds":[]}})).unwrap();
        let members: Vec<_> = ["writer", "reviewer", "leader"]
            .iter()
            .map(|name| json!({"name":name,"persona":name,"backend_key":"kimi"}))
            .collect();
        let body = json!({"mode":"office","members":members,"fallback":dir.path()});
        let mut bad = body.clone();
        bad["members"][2]["name"] = json!("");
        assert!(run(&hub, bad).is_err());
        assert!(bots::roster(&hub).unwrap().1.bots.is_empty());
        assert_eq!(
            run(&hub, json!({"action":"onboarding_status"})).unwrap()["hasWorkspaces"],
            false
        );
        run(&hub, body.clone()).unwrap();
        run(&hub, body).unwrap();
        let roster = bots::roster(&hub).unwrap().1;
        assert_eq!(roster.bots.len(), 3);
        assert!(roster.bots.iter().all(|b| b.backend_key == "kimi"
            && b.outbound.as_deref() == Some("draft")
            && b.workspaces.len() == 1));
        let children = &roster.bots[2].delegation.as_ref().unwrap().roles;
        assert_eq!(children.len(), 2);
        assert_eq!(children[0].bot_id.as_ref(), Some(&roster.bots[0].id));
        assert_eq!(
            roles::all(&hub.store.document(roles::KEY).unwrap())
                .unwrap()
                .len(),
            3
        );
    }
}
