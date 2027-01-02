use super::*;

pub(super) fn workspace_names(rows: &[Value]) -> Vec<String> {
    use kode_relay_protocol::pa_display_name;
    use std::path::Path;

    let mut seen = std::collections::HashSet::new();
    rows.iter().filter_map(|row| {
        if row["is_worktree"] == true || row["parent_workspace_id"].is_string() {
            return None;
        }
        let path = row["path"].as_str().unwrap_or_default().replace('\\', "/");
        if super::super::pa_home::internal_path(Path::new(&path)) || ["/kode/worktrees/", "/tmp/", ".kode-trash-"].iter().any(|part| path.contains(part))
            || (!path.is_empty() && super::super::worktrees::linked_marker(Path::new(&path)).is_some())
        {
            return None;
        }
        let name = row["name"].as_str().and_then(pa_display_name).or_else(|| {
            pa_display_name(Path::new(&path).file_name()?.to_str()?)
        })?;
        seen.insert(name.to_owned()).then(|| name.to_owned())
    }).collect()
}

pub(crate) fn device_summary(ctx: &Ctx, device_id: &str) -> DeviceStateSummary {
    use kode_relay_protocol::{PaPartnerSummary, PaPartnerTask};

    let hub = ctx.node_hub.lock().upgrade();
    let (_, mut workspaces) = crate::node_directory::local_workspaces(hub.as_ref());
    if let Some(profile) = hub.as_ref().and_then(|hub| reflection_profile(hub)) {
        workspaces.retain(|row| row["path"].as_str().is_some_and(|path|
            std::path::Path::new(path).is_absolute() && !private(&profile, "", "", path)));
    }
    let mut summary = DeviceStateSummary {
        device_id: device_id.into(),
        online: true,
        device_name: hub.iter().map(|h| h.node_id()).chain([device_id])
            .filter_map(|id| ctx.hosts.get(id))
            .find_map(|host| kode_relay_protocol::pa_display_name(&host.display_name).map(str::to_owned))
            .or_else(|| kode_relay_protocol::pa_display_name(&crate::cloud_sync::host_name()).map(str::to_owned)),
        os_arch: Some(crate::cloud_sync::node_os_arch()),
        workspaces: workspace_names(&workspaces),
        ..Default::default()
    };
    let Some(hub) = hub else { return summary };
    let Ok((_, roster)) = super::super::bots::roster(&hub) else { return summary };
    let sessions = crate::cloud_sync::session_snapshots(ctx);
    summary.active_contacts = contacts(&hub);
    summary.collab = super::super::ext::pa_proxy::collab::recent(&hub);
    summary.recent_collabs = super::super::ext::pa_proxy::collab::timeline(&hub);
    for contact in &mut summary.active_contacts {
        project_contact(&hub, contact);
        if hub.is_local_node(Some(&contact.device_id)) && contact.status != "completed" {
            contact.target_session_id = sessions.iter().find(|row| {
                contact.messaging_session_id.as_deref().is_some_and(|id| {
                    row["dto"]["messaging_session_id"].as_str() == Some(id)
                }) && row["dto"]["status"] != "exited"
            }).and_then(|row| row["local_id"].as_u64()).map(|id| id.to_string())
                .or_else(|| contact.target_session_id.clone());
        }
    }
    for contact in &mut summary.active_contacts {
        if contact.target_session_uuid.is_none() && hub.is_local_node(Some(&contact.device_id)) {
            contact.target_session_uuid = sessions.iter().find(|row| {
                row["local_id"].as_u64().is_some_and(|id| Some(id.to_string()) == contact.target_session_id)
            }).and_then(|row| row["dto"]["session_uuid"].as_str()).map(str::to_owned);
        }
    }
    let tasks = super::super::ext::pa_open_tasks(&hub);
    let ids = sessions.iter().filter_map(|row| row["local_id"].as_u64()).collect::<Vec<_>>();
    let activity = ctx.runtimes.activity(&ids);
    let usage = daily_usage(&hub);
    let profile = reflection_profile(&hub);
    let visible_workspace = |path: &str| {
        std::path::Path::new(path).is_absolute() && profile.as_ref().is_none_or(|p| !private(p, "", "", path))
    };
    let roster_root = roster.root();
    let quota_snap = crate::worker_inventory::quota_state(
        crate::quota_usage::cached_snapshot().as_ref(),
    );
    if quota_snap.fetched_at_ms > 0 {
        summary.quotas = Some(json!({
            "pressure": quota_snap.pressure,
            "fetched_at_ms": quota_snap.fetched_at_ms,
            "backends": quota_snap.backends,
        }));
    }
    let fleet_eval = super::super::ext::role_eval::fleet_stats(&hub);
    for bot in roster.bots {
        let main_session_id = online_partner_main(&sessions, &bot.id)
            .and_then(|dto| dto["messaging_session_id"].as_str())
            .map(str::to_owned);
        let active = sessions.iter().filter(|row| {
            row["dto"]["bot_id"].as_str() == Some(bot.id.as_str())
                && matches!(row["dto"]["status"].as_str(), Some("busy" | "starting"))
        }).collect::<Vec<_>>();
        let bot_tasks = tasks.iter().filter(|task| task.bot == bot.id).collect::<Vec<_>>();
        let mut busy_tasks = bot_tasks.len() as u32;
        summary.partner_tasks.extend(bot_tasks.iter().map(|task| PaPartnerTask {
            label: task.title.clone(),
            idle: task.status == "needs_user",
            task_id: Some(task.id.clone()),
            bot_id: Some(bot.id.clone()),
            bot_name: Some(bot.name.clone()),
            device_id: Some(task.payload["session_node_id"].as_str().unwrap_or(device_id).into()),
            session_uuid: if hub.is_local_node(task.payload["session_node_id"].as_str()) {
                task.session_id.and_then(|id| canonical_uuid(ctx, id, task.session_uuid.as_deref()))
                    .or_else(|| task.session_uuid.clone())
            } else { task.session_uuid.clone() },
            session_id: task.session_id.map(|id| id.to_string()),
            messaging_session_id: task.session_uuid.clone(),
            status: Some(task.status.clone()),
            kind: Some("partner_task".into()),
            updated_at_ms: Some(task.updated as i64),
        }));
        for row in active {
            if bot_tasks.iter().any(|task| task.session_id == row["local_id"].as_u64()) {
                continue;
            }
            busy_tasks += 1;
            if summary.active_contacts.iter().any(|contact| {
                hub.is_local_node(Some(&contact.device_id)) && active_contact(contact)
                    && contact.target_session_id.as_deref().and_then(|id| id.parse::<u64>().ok())
                        == row["local_id"].as_u64()
            }) {
                continue;
            }
            summary.partner_tasks.push(PaPartnerTask {
                label: row["dto"]["title"].as_str().unwrap_or(&bot.name).into(),
                idle: false,
                bot_id: Some(bot.id.clone()),
                bot_name: Some(bot.name.clone()),
                device_id: Some(device_id.into()),
                session_uuid: row["dto"]["session_uuid"].as_str().map(str::to_owned),
                session_id: row["local_id"].as_u64().map(|id| id.to_string()),
                messaging_session_id: row["dto"]["messaging_session_id"].as_str().map(str::to_owned),
                status: Some("busy".into()),
                kind: Some(if row["dto"]["bot_kind"] == "main" { "partner_task" } else { "child_session" }.into()),
                updated_at_ms: row["local_id"].as_u64().and_then(|id| activity.get(&id))
                    .map(|activity| activity.last_active_at as i64),
                ..Default::default()
            });
        }
        let persona_summary = super::super::ext::pa_fleet::persona_summary(&bot, &roster_root);
        let workspaces = bot.authorized_workspaces().filter(|path| visible_workspace(path))
            .map(str::to_owned).collect();
        let skill_slugs = bot.skills.iter().map(|skill| skill.slug.clone()).collect();
        let quota_pressure = quota_snap.backends.iter()
            .find(|row| row["backend"].as_str() == Some(bot.backend_key.as_str()))
            .and_then(|row| row["pressure"].as_f64());
        let degraded = fleet_eval.is_partner_degraded(&bot.id);
        summary.partners.push(PaPartnerSummary {
            avatar: bot.avatar.filter(|value| value.len() <= 256 && !value.starts_with("data:")),
            effective_tokens_24h: usage.as_ref().map(|totals| totals.get(&bot.id).copied().unwrap_or(0)),
            bot_id: bot.id,
            name: bot.name,
            tagline: bot.tagline.unwrap_or_default(),
            backend_key: Some(bot.backend_key),
            model: bot.model, reasoning_effort: bot.reasoning_effort,
            status: if busy_tasks > 0 { "busy" } else { "available" }.into(),
            main_session_id,
            messaging_node_id: Some(hub.node_id().into()),
            busy_tasks,
            persona_summary: Some(persona_summary),
            workspaces,
            skill_slugs,
            quota_pressure,
            degraded,
        });
    }
    summary.partner_tasks.extend(summary.active_contacts.iter().filter(|contact| {
        active_contact(contact) && !summary.partner_tasks.iter().any(|task| {
                contact.target_session_id.is_some() && task.session_id == contact.target_session_id
                    && hub.is_local_node(Some(&contact.device_id))
            })
    }).map(|contact| PaPartnerTask {
        label: contact.summary.clone(),
        idle: false,
        task_id: Some(contact.dispatch_id.clone()),
        bot_id: Some(contact.bot_id.clone()),
        bot_name: Some(contact.bot_name.clone()),
        device_id: Some(if hub.is_local_node(Some(&contact.device_id)) { device_id.into() } else { contact.device_id.clone() }),
        session_uuid: contact.target_session_uuid.clone(),
        session_id: contact.target_session_id.clone(),
        messaging_session_id: contact.messaging_session_id.clone(),
        status: Some(contact.status.clone()),
        kind: Some(if contact.mode == "ask" { "pa_ask" }
            else if hub.is_local_node(Some(&contact.device_id)) { "child_session" }
            else { "pa_task" }.into()),
        updated_at_ms: Some(contact.updated_at_ms),
    }).collect::<Vec<_>>());
    summary
}

type Totals = Arc<std::collections::HashMap<String, u64>>;

pub(in crate::messaging) struct UsageWindow {
    revision: u64,
    since: u64,
    oldest: u64,
    totals: Totals,
}

// Cache per Hub. A document write invalidates the snapshot immediately, while
// the oldest included event bounds reuse even when no new events arrive.
pub(super) fn daily_usage(hub: &Hub) -> Option<Totals> {
    let since = crate::now_ms().saturating_sub(86_400_000);
    let mut cache = hub.pa_usage.lock();
    let revision = hub.store.document_revision(DOCUMENT).ok()?;
    if let Some(window) = cache.as_ref() {
        if revision == window.revision && (window.since..=window.oldest).contains(&since) {
            return Some(window.totals.clone());
        }
    }
    let (revision, state) = load(&hub.store).ok()?;
    let mut oldest = u64::MAX;
    let mut totals = std::collections::HashMap::<String, u64>::new();
    for item in state.eval_ledger.into_iter().filter(|e| e.timestamp_ms >= since) {
        oldest = oldest.min(item.timestamp_ms);
        let total = totals.entry(item.bot_id).or_default();
        *total = total.saturating_add(item.tokens);
    }
    let totals = Arc::new(totals);
    *cache = Some(UsageWindow { revision, since, oldest, totals: totals.clone() });
    Some(totals)
}

pub(super) fn project_task_runtime(hub: &Hub, result: &mut Value) {
    let local_tasks = crate::messaging::ext::pa_open_tasks(hub);
    for pointer in ["/devices/0/partner_tasks", "/snapshot/devices/0/partner_tasks"] {
        if let Some(rows) = result.pointer_mut(pointer).and_then(Value::as_array_mut) {
            for row in rows {
                let Some(task) = local_tasks.iter().find(|task| row["task_id"] == task.id) else { continue };
                for key in ["dispatch_id", "session_title", "worktree_path"] {
                    row[key] = task.payload["pa_dispatch"][key].clone();
                }
                row["reason"] = json!(task.reason);
                row["runtime_status"] = task.payload["runtime_status"].clone();
            }
        }
    }
}
