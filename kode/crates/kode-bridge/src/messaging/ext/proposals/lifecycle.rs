use super::*;
use crate::messaging::{
    bot_prompt,
    ext::{store::WatchRecord, watch_spec::Spec},
    pa_local, workspaces,
};
use anyhow::{ensure, Context, Result};
use std::path::Path;

#[derive(Deserialize, Serialize, Default, Clone)]
pub(super) struct Snapshot {
    bots: Vec<Bot>,
    watches: Vec<WatchRecord>,
}
fn snapshot(hub: &Hub, r: &bots::Roster, ids: &[String]) -> Result<Snapshot> {
    Ok(Snapshot {
        bots: r
            .bots
            .iter()
            .filter(|b| ids.contains(&b.id))
            .cloned()
            .collect(),
        watches: hub
            .ext
            .store
            .watches()?
            .into_iter()
            .filter(|w| ids.contains(&w.bot) && w.spec["on"]["topic"] == "schedule")
            .collect(),
    })
}
fn list(v: &Value) -> Result<Vec<String>> {
    if v.is_null() {
        Ok(vec![])
    } else {
        Ok(serde_json::from_value(v.clone())?)
    }
}
fn required<'a>(a: &'a Value, k: &str) -> Result<&'a str> {
    a[k].as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .with_context(|| format!("Missing {k}"))
}
fn workspace(hub: &Hub, s: &str) -> Result<String> {
    let doc = hub.store.document("workspaces")?;
    let mut rows = doc["value"]["tables"]["workspaces"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(k, v)| k.as_str() == s || v["name"] == s || v["title"] == s);
    let p = if Path::new(s).is_absolute() {
        s
    } else {
        let (_, v) = rows.next().context("Unknown workspace")?;
        ensure!(rows.next().is_none(), "Ambiguous workspace");
        required(v, "path")?
    };
    let path = workspaces::canonical(p).map_err(|_| anyhow::anyhow!("Unavailable workspace"))?;
    ensure!(Path::new(&path).is_dir(), "Not a directory");
    ensure!(
        !pa_local::reflection_profile(hub)
            .is_some_and(|profile| pa_local::private(&profile, "", "", &path)),
        "Private workspace"
    );
    Ok(path)
}
fn idle(hub: &Hub, ids: &[String]) -> Result<()> {
    for id in ids {
        ensure!(
            !hub.ext
                .store
                .tasks(Some(id), 0)?
                .iter()
                .any(|t| t.status == "in_progress"),
            "Drain or reassign in-progress tasks first"
        );
    }
    ensure!(
        !hub.ext
            .store
            .open_runs()?
            .iter()
            .any(|r| ids.contains(&r.bot)),
        "Drain scheduled runs first"
    );
    if let Some(ctx) = hub.ctx.upgrade() {
        for row in crate::cloud_sync::session_snapshots(&ctx) {
            let d = &row["dto"];
            if ids.iter().any(|id| d["bot_id"] == *id) && d["runtime_online"] == true {
                ensure!(
                    d["status"] == "exited" || (d["bot_kind"] == "main" && d["status"] == "idle"),
                    "Drain active partner sessions first"
                );
            }
        }
    }
    Ok(())
}
fn schedule_changes(a: &Value, bot: &Bot, rows: &mut Vec<WatchRecord>, create: bool) -> Result<()> {
    for id in list(&a["remove_schedules"])? {
        let i = rows
            .iter()
            .position(|w| w.id == id)
            .context("Unknown partner schedule")?;
        rows.remove(i);
    }
    let items = &a[if create {
        "schedules"
    } else {
        "upsert_schedules"
    }];
    ensure!(
        items.is_null() || items.is_array(),
        "Expected schedules array"
    );
    for item in items.as_array().into_iter().flatten() {
        let cron = required(item, "cron")?;
        crate::messaging::ext::schedule::Cron::parse(cron)?;
        let spec: Spec = serde_json::from_value(
            json!({"name":required(item,"name")?,"on":{"topic":"schedule","match":{"cron":cron}},"do":required(item,"instructions")?,"policy":{"permission":"plan","max_runs_per_hour":2,"report_to_main":true,"notify":"attention"}}),
        )?;
        spec.validate()?;
        let id = if let Some(id) = item["schedule_id"].as_str() {
            let i = rows
                .iter()
                .position(|w| w.id == id)
                .context("Unknown partner schedule")?;
            rows.remove(i);
            id.to_owned()
        } else {
            format!("watch-{}", uuid::Uuid::new_v4().simple())
        };
        rows.push(WatchRecord {
            id,
            bot: bot.id.clone(),
            spec: json!(spec),
            enabled: item["enabled"].as_bool().unwrap_or(true),
            updated: crate::now_ms(),
        });
    }
    Ok(())
}
pub(super) fn run(hub: &Hub, id: &str, a: &Value, commit: bool) -> Result<Value> {
    let kind = required(a, "evolution_action")?;
    let create = kind == "create_partner";
    let archive = kind == "archive_partner";
    if commit
        && hub
            .ext
            .store
            .state(&format!("{REVISION_PREFIX}{id}"))?
            .is_some()
    {
        return Ok(Value::Null);
    }
    let (version, r) = bots::roster(hub)?;
    let mut ids = list(&a["bot_ids"])?;
    ensure!(archive || ids.is_empty(), "Batch only for archive");
    if create {
        ids.push(format!("pa-{}", &super::super::store::digest(id)[..24]))
    } else if let Some(s) = a["bot_id"].as_str() {
        ids.push(s.into())
    }
    let key = ids.first().context("Missing bot_id")?;
    let before = snapshot(hub, &r, &ids)?;
    ensure!(
        if create {
            before.bots.is_empty()
        } else {
            before.bots.len() == ids.len()
        },
        "Unknown or duplicate partner"
    );
    if let Some(profile) = pa_local::reflection_profile(hub) {
        ensure!(
            !before
                .bots
                .iter()
                .flat_map(Bot::authorized_workspaces)
                .any(|p| pa_local::private(&profile, "", "", p)),
            "Private partner workspace"
        );
    }
    let mut after = before.clone();
    let sources = skills::catalog();
    if archive {
        idle(hub, &ids)?;
        after.bots.clear();
        for w in &mut after.watches {
            w.enabled = false
        }
    } else {
        if create {
            required(a, "gap_reason")?;
            let persona = required(a, "persona").or_else(|_| required(a, "system_prompt"))?;
            let mut b: Bot = serde_json::from_value(
                json!({"name":required(a,"name")?,"backend_key":required(a,"backend_key")?,"persona":persona,"model":a["model"],"tagline":a["tagline"],"reasoning_effort":a["reasoning_effort"],"permission_ceiling":a["permission_ceiling"].as_str().unwrap_or("default"),"outbound":a["outbound"].as_str().unwrap_or("draft"),"auto_workspace_binding":false}),
            )?;
            if a["delegation"] != "inherit" && !a["delegation"].is_null() {
                let config: bots::BotDelegation = serde_json::from_value(a["delegation"].clone())?;
                let registry = hub.store.document("agents")?;
                for role in &config.roles {
                    if role.effective_target_kind()
                        == crate::messaging::delegation_roles::TargetKind::Agent
                    {
                        ensure!(
                            registry["value"]["profiles"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .any(|p| p["id"] == role.profile_id),
                            "Unregistered Agent profile"
                        );
                    }
                }
                b.delegation = Some(config);
            }
            after.bots.push(b);
        }
        let b = &mut after.bots[0];
        for s in list(&a["remove_workspaces"])? {
            let p = workspace(hub, &s)?;
            if b.default_cwd.as_ref() == Some(&p) {
                b.default_cwd = None
            }
            b.workspaces.retain(|w| w != &p);
        }
        for s in list(
            &a[if create {
                "workspaces"
            } else {
                "add_workspaces"
            }],
        )? {
            let p = workspace(hub, &s)?;
            if !b.workspaces.contains(&p) {
                b.workspaces.push(p)
            }
        }
        if create {
            if let Some(old) = r.bots.iter().find(|old| {
                old.name.to_lowercase() == b.name.to_lowercase()
                    || (a["allow_overlap"] != true
                        && b.workspaces.first().is_some_and(|p| {
                            old.authorized_workspaces()
                                .next()
                                .and_then(|s| workspaces::canonical(s).ok())
                                .as_ref()
                                == Some(p)
                        })
                        && (old.persona.trim() == b.persona
                            || b.tagline
                                .as_ref()
                                .is_some_and(|s| !s.is_empty() && Some(s) == old.tagline.as_ref())))
            }) {
                ensure!(
                    !commit,
                    "Duplicate partner, use equip_partner for {}",
                    old.id
                );
                return Ok(
                    json!({"rejected":true,"bot_id":old.id,"suggested_action":"equip_partner"}),
                );
            }
        }
        for s in list(&a["remove_skills"])? {
            ensure!(
                sources.contains_key(&s) && b.skills.iter().any(|t| t.slug == s),
                "Unknown installed skill"
            );
            b.skills.retain(|t| t.slug != s);
        }
        for s in list(&a[if create { "skills" } else { "add_skills" }])? {
            let skill = &sources.get(&s).context("Unknown or unsafe skill")?.1;
            if !b.skills.iter().any(|t| t.slug == s) {
                b.skills.push(skill.clone())
            }
        }
        if create {
            tuning::validate_effort(
                hub,
                &b.backend_key,
                b.model.as_deref(),
                b.reasoning_effort.as_deref(),
            )
            .map_err(|e| anyhow::anyhow!(e.1))?;
        }
        let mut check = r.clone();
        bots::apply(
            &mut check,
            bots::Change::Upsert { bot: b.clone() },
            crate::now_ms(),
        )?;
        if create {
            *b = check.bots.pop().context("Partner unavailable")?;
            b.id = key.clone()
        }
        schedule_changes(a, b, &mut after.watches, create)?;
    }
    if commit {
        let mut rev = trial(hub, id, kind, key, json!(before)).map_err(|e| anyhow::anyhow!(e.1))?;
        rev.payload = json!(after);
        install(hub, version, r, &before, &after, &sources, &rev)?;
    }
    let high = before.bots.iter().chain(&after.bots).any(|b| {
        b.permission_ceiling == "bypassPermissions"
            || b.outbound.as_deref().is_some_and(|v| v != "draft")
    });
    Ok(json!({"high":high}))
}
pub(super) fn revert(hub: &Hub, rev: &PaRevisionRecord) -> Result<()> {
    let before: Snapshot = serde_json::from_value(rev.payload.clone())?;
    let mut after: Snapshot =
        serde_json::from_value(rev.prior_value.clone().context("Missing prior")?)?;
    let (version, r) = bots::roster(hub)?;
    let ids: Vec<_> = before
        .bots
        .iter()
        .chain(&after.bots)
        .map(|b| b.id.clone())
        .collect();
    let current = snapshot(hub, &r, &ids)?;
    if rev.kind == "create_partner" {
        idle(hub, &ids)?
    } else {
        let mut expected = before.watches.clone();
        let mut actual = current.watches.clone();
        expected.sort_by_key(|w| w.id.clone());
        actual.sort_by_key(|w| w.id.clone());
        ensure!(actual == expected, "Schedule drift");
    }
    if rev.kind == "equip_partner" {
        let mut b = current.bots.first().context("Missing partner")?.clone();
        let expected = &before.bots[0];
        ensure!(
            b.skills == expected.skills
                && b.workspaces == expected.workspaces
                && b.default_cwd == expected.default_cwd,
            "Equipment drift"
        );
        b.skills = after.bots[0].skills.clone();
        b.workspaces = after.bots[0].workspaces.clone();
        b.default_cwd = after.bots[0].default_cwd.clone();
        after.bots[0] = b;
    }
    ensure!(current.bots.len() == before.bots.len(), "Roster drift");
    let mut reverted = rev.clone();
    reverted.lifecycle = PaRevisionLifecycle::Reverted;
    install(
        hub,
        version,
        r,
        &current,
        &after,
        &skills::catalog(),
        &reverted,
    )
}
fn install(
    hub: &Hub,
    version: u64,
    mut r: bots::Roster,
    from: &Snapshot,
    to: &Snapshot,
    sources: &skills::Catalog,
    rev: &PaRevisionRecord,
) -> Result<()> {
    let _guard = hub.gate.lock();
    ensure!(bots::roster(hub)?.0 == version, "Roster changed");
    let previous = json!(r);
    let root = r.root();
    let mut undo = skills::Undo::default();
    for b in &to.bots {
        if rev.kind != "archive_partner" {
            let mut bare = from.bots.first().unwrap_or(b).clone();
            bare.skills.clear();
            let home = bot_prompt::prepare_bot_home(hub, &bare, &root)?;
            undo.sync(
                &home,
                from.bots.first().map_or(&[], |b| &b.skills),
                &b.skills,
                sources,
            )?;
            bot_prompt::write_bot_rule_files(&home, &bot_prompt::effective_prompt(hub, b))?;
        }
        if let Some(row) = r.bots.iter_mut().find(|old| old.id == b.id) {
            *row = b.clone()
        } else {
            r.bots.push(b.clone())
        }
    }
    if to.bots.is_empty() {
        r.bots.retain(|b| !from.bots.iter().any(|t| t.id == b.id))
    }
    hub.store
        .save_documents(vec![(bots::DOCUMENT, version, json!(r))])?;
    if let Err(e) = save_with_schedules(hub, rev, Some((&from.watches, &to.watches))) {
        hub.store
            .save_documents(vec![(bots::DOCUMENT, version + 1, previous)])?;
        for old in &from.bots {
            bot_prompt::refresh_bot_rule_files(hub, old, &root);
        }
        anyhow::bail!("{}", e.1)
    }
    undo.0.clear();
    drop(_guard);
    hub.ext.watches.changed(hub);
    if to.bots.is_empty() {
        release_idle_mains(hub, &from.bots)
    } else if rev.kind == "archive_partner" {
        for main in to.bots.iter().filter_map(|b| b.main_session.as_ref()) {
            if let Err(error) =
                crate::messaging::session_lifecycle::restore_session(hub, &main.session_id, true)
            {
                tracing::warn!(%error,"Could not restore partner main");
            }
        }
    }
    Ok(())
}

// The execution host rechecks pending input and activity before releasing a process.
fn release_idle_mains(hub: &Hub, bots: &[Bot]) {
    let Some(ctx) = hub.ctx.upgrade() else { return };
    let Some(host) = ctx.node_hub.lock().upgrade() else {
        return;
    };
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return;
    };
    for row in crate::cloud_sync::session_snapshots(&ctx) {
        let dto = &row["dto"];
        if dto["status"] != "idle" || dto["bot_kind"] != "main" || dto["runtime_online"] != true {
            continue;
        }
        let Some(bot) = bots.iter().find(|b| dto["bot_id"] == b.id) else {
            continue;
        };
        let Some(session) = dto["messaging_session_id"].as_str().map(str::to_owned) else {
            continue;
        };
        let host = host.clone();
        let id = bot.id.clone();
        runtime.spawn(async move {
            if !bots::roster(&host).is_ok_and(|(_, r)| !r.bots.iter().any(|b| b.id == id)) {
                return;
            }
            let source = crate::messaging::model::Address {
                node_id: host.node_id().into(),
                session_id: "pa".into(),
            };
            if let Err(error) =
                crate::messaging::session_archive::local(&host, &source, &session, None).await
            {
                tracing::warn!(%error,"Could not release archived partner main");
            }
        });
    }
}
