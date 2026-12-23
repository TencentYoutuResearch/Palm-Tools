//! How bots get the user's attention: notifications (held during quiet hours
//! and released as one digest per bot) and messages queued into a bot's main conversation.
use super::store::BotNotification;
use crate::messaging::{bot_prompt, bots, session_tree, Hub};
use anyhow::Result;
use chrono::{Local, Timelike};
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[path = "notification_text.rs"]
mod notification_text;
use notification_text::{clip, plain_text};

const HELD: &str = "held_notifications";
const MAX_HELD_REPORTS: usize = 30;

fn quiet_now(roster: &bots::Roster) -> bool {
    let now = Local::now();
    roster.quiet_hours.as_ref().is_some_and(|quiet| quiet.contains(now.hour() * 60 + now.minute()))
}

fn publish_count(hub: &Hub, bot: &str, count: u64) {
    hub.ext.ui.send(json!({
        "type":"bot-notifications-updated", "extension":"kode", "bot":bot, "notification_unread":count,
    }));
}

fn with_bot_identity(hub: &Hub, profile: &bots::Bot, mut note: Value) -> Value {
    let agents = hub.store.document("agents").unwrap_or_default();
    note["bot"] = json!(profile.id);
    note["bot_id"] = json!(profile.id);
    note["bot_name"] = json!(profile.name);
    note["avatar"] = json!(profile.avatar);
    note["bot_agent_type"] = json!(bots::agent_type(&agents["value"], &profile.backend_key));
    note["title"] = json!(clip(profile.name.trim(), 80));
    note["group"] = json!(format!("bot:{}", profile.id));
    note["silent"] = json!(false);
    note
}

fn report_root(hub: &Hub, profile: &bots::Bot, session: u64) -> Option<u64> {
    let tree = hub.store.document(session_tree::DOCUMENT).ok()?;
    let ctx = hub.ctx.upgrade();
    let snapshots = ctx.as_ref().map(|ctx| ctx.runtimes.shared_identities()).unwrap_or_default();
    let aliases = bot_prompt::session_alias_graph(hub, &snapshots);
    let source = session.to_string();
    let root = session_tree::resolve_root(&source, &tree, &aliases)?;
    if root == source {
        return Some(session);
    }
    let preferred = profile.main_session.as_ref().map_or("", |main| main.runtime.as_str());
    let keys = bot_prompt::expand_session_key(&root, &aliases);
    ctx.and_then(|ctx| ctx.runtimes.resolve_live(preferred, &root, &keys))
        .or_else(|| session_tree::public_id(&root))
        .or_else(|| keys.iter().find_map(|key| session_tree::public_id(key)))
        .filter(|id| *id != session)
}

/// Main-conversation turn reports can alert the desktop but never accrue unread.
pub fn notify_report(hub: &Hub, bot: &str, key: &str, body: &str, session: u64) {
    let _gate = hub.ext.notification_gate.lock();
    let Ok((_, roster)) = bots::roster(hub) else { return };
    let Some(profile) = roster.bots.iter().find(|entry| entry.id == bot) else { return };
    let note = with_bot_identity(hub, profile, json!({
        "type":"notify", "extension":"kode", "id":format!("report:{bot}:{key}"),
        "notification_kind":"report", "subtitle":"完成报告", "body":body,
        "body_plain":clip(&plain_text(body), 220), "severity":"success", "panel":null,
        "session_id":report_root(hub, profile, session), "source_session_id":session, "desktop_only":true,
    }));
    if quiet_now(&roster) {
        let mut held = hub.ext.store.state(HELD).ok().flatten().and_then(|v| v.as_array().cloned()).unwrap_or_default();
        if held.iter().any(|row| row["id"] == note["id"]) { return; }
        held.push(note);
        let excess = held.len().saturating_sub(MAX_HELD_REPORTS);
        held.drain(..excess);
        let _ = hub.ext.store.set_state(HELD, &Value::Array(held));
        return;
    }
    hub.ext.ui.send(note);
}

pub(in crate::messaging) fn unread(hub: &Hub) -> Result<BTreeMap<String, u64>> {
    hub.ext.store.unread_bot_notifications()
}

pub(in crate::messaging) fn mark_read(hub: &Hub, id: &str) -> Result<bots::Roster> {
    bots::require_explicit_id(id)?;
    let _gate = hub.ext.notification_gate.lock();
    let (_, roster) = bots::roster(hub)?;
    if !roster.bots.iter().any(|bot| bot.id == id) {
        anyhow::bail!("unknown bot");
    }
    hub.ext.store.read_bot_notifications(id)?;
    // The badge is max(notification unread, unseen watch runs). Opening a
    // partner clears both halves on this host, so the write side covers the
    // same facts the client's partnerStatus().unreadCount reads.
    if hub.ext.store.mark_runs_seen(id)? {
        hub.ext.watches.changed(hub);
    }
    publish_count(hub, id, 0);
    close_notification(hub, id, None);
    Ok(roster)
}

pub(super) fn close_notification(hub: &Hub, bot: &str, target_id: Option<&str>) {
    // Only an explicit None may close the whole group.
    if target_id.is_some_and(|id| id.trim().is_empty()) {
        return;
    }
    let mut message = json!({
        "type":"notification-close", "extension":"kode", "bot":bot,
        "group":format!("bot:{bot}"),
    });
    if let Some(id) = target_id { message["target_id"] = json!(id); }
    hub.ext.ui.send(message);
}

pub(super) fn notice_id(bot: &str, key: &str) -> String {
    format!("{bot}:{key}")
}

/// Persist one business event before publishing the unread count or alert.
pub(super) fn notify(hub: &Hub, bot: &str, key: &str, subtitle: &str, body: &str, severity: &str, session: Option<u64>, task_title: Option<&str>) {
    // Order count updates with inserts, mark-read and quiet-hour release.
    let _gate = hub.ext.notification_gate.lock();
    let result = (|| -> Result<()> {
        let (_, roster) = bots::roster(hub)?;
        let Some(target) = roster.bots.iter().find(|row| row.id == bot) else { return Ok(()) };
        let held = quiet_now(&roster);
        let live_subtitle = clip(subtitle, 80);
        let task_label = task_title
            .map(|value| plain_text(value).split_whitespace().collect::<Vec<_>>().join(" "))
            .filter(|value| !value.is_empty());
        let stored_title = match task_label.as_deref() {
            Some(label) => {
                let combined = format!("{live_subtitle} · {label}");
                clip(&combined, 80).to_owned()
            }
            None => live_subtitle.to_string(),
        };
        let note = BotNotification {
            id: format!("bn_{}", uuid::Uuid::new_v4().simple()),
            bot, key, session_id: session,
            title: stored_title,
            body: body.into(),
            severity,
            created_at: crate::now_ms(),
        };
        if let Some(count) = hub.ext.store.insert_bot_notification(&note, held)? {
            publish_count(hub, bot, count);
            if !held {
                let mut plain = plain_text(body);
                if let Some(title) = task_label.as_deref() {
                    plain = if plain.is_empty() || plain == title { format!("任务：{title}") }
                        else { format!("任务：{title}\n{plain}") };
                }
                hub.ext.ui.send(with_bot_identity(hub, target, json!({
                    "type":"notify", "extension":"kode", "panel":null,
                    "id":notice_id(bot, key), "notification_id":note.id, "subtitle":live_subtitle,
                    "body":note.body, "body_plain":clip(&plain, 220), "severity":severity,
                    "notification_kind":if severity == "success" { "completed" } else { "attention" },
                    "session_id":target.main_session.as_ref().map(|main| &main.session_id),
                    "source_session_id":session,
                })));
            }
        }
        Ok(())
    })();
    if let Err(error) = result {
        tracing::warn!(%error, bot, "could not persist bot notification");
    }
}

/// After quiet hours, send one digest per bot with unread held notifications.
pub fn release_held(hub: &Hub) {
    let _gate = hub.ext.notification_gate.lock();
    if let Err(error) = release(hub) {
        tracing::warn!(%error, "could not release held bot notifications");
    }
}

fn release(hub: &Hub) -> Result<()> {
    let (_, roster) = bots::roster(hub)?;
    if quiet_now(&roster) {
        return Ok(());
    }
    let active = roster.bots.iter().map(|bot| bot.id.as_str()).collect::<Vec<_>>();
    let digests = hub.ext.store.release_bot_notifications(&active)?;
    for target in &roster.bots {
        let Some(held) = digests.get(&target.id) else { continue };
        let lines = held.titles.iter().map(|title| format!("• {title}")).collect::<Vec<_>>();
        let remaining = held.total.saturating_sub(lines.len() as u64);
        let more = if remaining > 0 { format!("\n……另有 {remaining} 条") } else { String::new() };
        let body = format!("{}{more}", lines.join("\n"));
        hub.ext.ui.send(with_bot_identity(hub, target, json!({
            "type":"notify", "extension":"kode", "panel":null,
            "notification_id":format!("digest-{}", held.id),
            "id":format!("digest-{}-{}", target.id, held.id), "notification_kind":"digest",
            "subtitle":clip(&format!("免打扰摘要 · {} 条", held.total), 80),
            "body":body, "body_plain":clip(&plain_text(&body), 220),
            "severity":if held.warning { "warning" } else { "info" },
            "session_id":target.main_session.as_ref().map(|main| &main.session_id),
        })));
    }
    // Reports stay separate from durable unread notices. Keep the GUI's
    // partner identity and numeric click target without exposing report text.
    if let Some(Value::Array(held)) = hub.ext.store.state(HELD)?.filter(|v| v.as_array().is_some_and(|rows| !rows.is_empty())) {
        hub.ext.store.set_state(HELD, &json!([]))?;
        for target in &roster.bots {
            let reports: Vec<_> = held.iter().filter(|note| note["bot"] == target.id).collect();
            let Some(latest) = reports.last() else { continue };
            let severity = if reports.iter().any(|note| note["severity"] != "success") { "warning" } else { "info" };
            let key = latest["id"].as_str().map(str::to_owned).unwrap_or_else(|| {
                use sha2::{Digest, Sha256};
                format!("legacy-{:x}", Sha256::digest(latest.to_string()))
            });
            let body = format!("免打扰期间有 {} 条完成报告", reports.len());
            hub.ext.ui.send(with_bot_identity(hub, target, json!({
                "type":"notify", "extension":"kode", "id":format!("digest-{}-{key}", target.id),
                "subtitle":clip(&format!("免打扰摘要 · {} 条", reports.len()), 80), "notification_kind":"digest",
                "body":body, "body_plain":body, "severity":severity, "panel":null,
                "source_session_id":latest["source_session_id"],
                "desktop_only":true, "session_id":latest["session_id"].as_u64().and_then(|id| report_root(hub, target, id)),
            })));
        }
    }
    Ok(())
}

/// Queue `text` into the bot's main conversation, where the bot reads it and
/// talks to the user. `except` is the session the text is about, which never
/// receives it: over session messaging it is the sender. Without messaging
/// the text is typed into the conversation.
pub fn post_to_main(hub: &Hub, bot: &str, text: String, rid: String, except: Option<(u64, Option<String>)>) -> bool {
    let Some(ctx) = hub.ctx.upgrade() else { return false };
    let Ok((_, roster)) = crate::messaging::bots::roster(hub) else { return false };
    let Some(bot_def) = roster.bots.iter().find(|b| b.id == bot).cloned() else { return false };
    let Some(main) = bot_def.main_session.clone() else { return false };
    if super::relay::post_to_main(hub, &bot_def, &text, &rid, except.as_ref().map(|(id, _)| *id)).is_some() {
        return true;
    }
    let (except_id, except_uuid) = except.unwrap_or_default();
    // Typed-in text is still Kode's, not the user's: runtimes that keep
    // message sources record it as a report.
    let (report_kind, report_title) = report_source(&text);
    let report_session = except_uuid.clone().or_else(|| (except_id != 0).then(|| except_id.to_string()));

    let snapshots = ctx.runtimes.shared_identities();
    let index = hub
        .store
        .document("dsh-session-index")
        .map(|d| d["value"].clone())
        .unwrap_or_default();
    let aliases = crate::messaging::bot_prompt::build_session_aliases(&index, &snapshots);
    let expanded = crate::messaging::bot_prompt::expand_session_key(&main.session_id, &aliases);

    if let Some(ex_uuid) = except_uuid.as_deref() {
        if expanded.iter().any(|k| k == ex_uuid) {
            return false;
        }
    }

    let live = ctx.runtimes.directory(None, true);
    if let Some(id) = crate::messaging::bots::live_main(&live, &main, &expanded)
        .and_then(|row| row["local_id"].as_u64())
        .filter(|id| *id != except_id)
    {
        tokio::spawn(async move {
            if let Err(e) = ctx.runtimes.command(id, "input", json!({"text": text, "report_kind": report_kind, "report_title": report_title, "report_session": report_session}), &rid).await {
                tracing::warn!(error=%e, "message not posted to the bot's main conversation");
            }
        });
        return true;
    }

    // A dsh main session (or session bridged to dsh when GUI is down) is woken by dsh itself.
    let dsh_sid = if main.runtime == "dsh" {
        Some(main.session_id.clone())
    } else {
        expanded.iter().find(|k| k.starts_with("session-")).cloned()
    };
    if let Some(session_id) = dsh_sid.filter(|_| ctx.runtimes.available("dsh") && (main.runtime == "dsh" || !ctx.runtimes.available("gui"))) {
        tokio::spawn(async move {
            if let Err(e) = ctx
                .runtimes
                .request("dsh", None, "bot_report", json!({"session_id": session_id, "text": text, "report_kind": report_kind, "report_title": report_title, "report_session": report_session}), &rid)
                .await
            {
                tracing::warn!(error=%e, "message not delivered to the bot's unloaded dsh conversation");
            }
        });
        return true;
    }

    // A GUI (TUI) main session that was closed/unloaded is resumed directly in GUI.
    if ctx.runtimes.available("gui") && !bot_def.backend_key.is_empty() {
        let resume_uuid = if main.runtime == "gui" && !main.session_id.starts_with("kode:runtime:") {
            Some(main.session_id.clone())
        } else {
            expanded
                .iter()
                .find(|k| !k.starts_with("session-") && !k.starts_with("kode:runtime:"))
                .cloned()
        };
        let root = roster.root();
        // The main conversation runs in the bot home: folder, skill links and
        // AGENTS.md/CLAUDE.md are made ready together before the wake.
        let home = crate::messaging::bot_prompt::prepare_bot_home(hub, &bot_def, &root)
            .unwrap_or_else(|_| bot_def.home(&root));
        let persona = crate::messaging::bot_prompt::effective_prompt(hub, &bot_def);
        let cwd = home.to_string_lossy().into_owned();
        tokio::spawn(async move {
            let wake_rid = format!("{rid}.wake");
            let mut payload = json!({
                "backend_key": bot_def.backend_key,
                "cwd": cwd,
                "permission_mode": bot_def.permission_ceiling,
                "system_prompt": persona,
                "title": bot_def.name,
            });
            if let Some(model) = &bot_def.model {
                payload["model"] = json!(model);
            }
            if let Some(uuid) = &resume_uuid {
                payload["resume_session_uuid"] = json!(uuid);
            }
            let dto = match ctx.runtimes.request("gui", None, "create_session", payload, &wake_rid).await {
                Ok(dto) => dto,
                Err(e) => {
                    tracing::warn!(error=%e, "failed to wake unloaded GUI main conversation");
                    return;
                }
            };
            let Some(id) = dto["id"].as_u64() else { return };
            let final_text = if resume_uuid.is_some() || dto["system_prompt"] == "applied" {
                text
            } else {
                format!("{persona}\n\n{text}")
            };
            let mut bus = ctx.bus.subscribe();
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(90);
            loop {
                match ctx
                    .runtimes
                    .snapshot(id)
                    .as_ref()
                    .and_then(|s| s["status"].as_str().map(str::to_owned))
                    .as_deref()
                {
                    Some("idle") => {
                        if let Err(e) = ctx.runtimes.command(id, "input", json!({"text": final_text}), &rid).await {
                            tracing::warn!(error=%e, "message not delivered to woken GUI main conversation");
                        }
                        return;
                    }
                    Some("exited") | None => return,
                    _ => {}
                }
                tokio::select! {
                    _ = bus.recv() => {}
                    _ = tokio::time::sleep(std::time::Duration::from_secs(2)) => {}
                    _ = tokio::time::sleep_until(deadline) => return,
                }
            }
        });
        return true;
    }

    false
}

/// `(report_kind, title)` of text Kode posts into a main conversation.
fn report_source(text: &str) -> (String, String) {
    let report = crate::session_subagents::report(text, Some("system")).unwrap_or_default();
    (
        report["kind"].as_str().unwrap_or("system").to_owned(),
        report["title"].as_str().unwrap_or("Kode 通知").to_owned(),
    )
}

#[cfg(test)]
mod tests {
    use super::report_source;

    #[test]
    fn typed_in_reports_keep_their_kind_and_title() {
        assert_eq!(report_source("【关注 · 企业微信】你在独立会话里完成了这次关注任务，原始结论如下。"), ("watch".into(), "关注 · 企业微信".into()));
        assert_eq!(report_source("【任务卡住 · 发布】执行它的会话已经 3 小时没有动静。"), ("subtask".into(), "任务卡住 · 发布".into()));
        assert_eq!(report_source("Something Kode noticed"), ("system".into(), "系统通知".into()));
    }
}
