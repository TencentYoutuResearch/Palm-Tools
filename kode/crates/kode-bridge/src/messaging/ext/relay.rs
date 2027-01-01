//! Bot traffic over Kode's session messaging. What reaches a bot's main
//! conversation - its watches, its task board, the conclusions of helper
//! sessions it dispatched - travels as session messages: durable, receipted,
//! queued until the conversation is idle, and waking an unloaded dsh
//! conversation. A helper's message replies to the assignment that created
//! it, so the bot reads it as a result to report. Text Kode writes itself
//! comes from a notice principal (`kode:notice:...`) that never comes online.
//! Callers fall back to typing into the conversation when messaging is off or
//! the main conversation cannot receive.
use super::super::{
    bot_prompt,
    bots,
    bots::Bot,
    model::{valid_id, Address, Message, RegisterRequest, SendRequest, Status, MAX_CONTENT_BYTES, MAX_TITLE_CHARS},
    worktrees, Hub,
};
use kode_protocol::BotTaskKind;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc};

const NOTICE_PREFIX: &str = "kode:notice:";
const HELPER_PREFIX: &str = "helper:";

/// Every key naming the runtime session `session`, aliases included.
fn session_keys(hub: &Hub, ctx: &crate::Ctx, session: u64) -> Vec<String> {
    let mut seeds = vec![format!("kode:runtime:gui:{session}")];
    if let Some(dto) = ctx.runtimes.snapshot(session) {
        for key in ["runtime_session_id", "session_uuid", "native_thread_id"] {
            if let Some(value) = dto[key].as_str().filter(|v| !v.is_empty()) {
                seeds.push(value.to_owned());
            }
        }
    }
    seeds.extend(hub.native.lock().iter().filter(|(_, id)| **id == session).map(|(key, _)| key.clone()));
    expand(hub, ctx, seeds)
}

fn expand(hub: &Hub, ctx: &crate::Ctx, seeds: Vec<String>) -> Vec<String> {
    let index = hub.store.document("dsh-session-index").map(|d| d["value"].clone()).unwrap_or_default();
    let aliases = bot_prompt::build_session_aliases(&index, &ctx.runtimes.shared_identities());
    let mut keys = vec![];
    for seed in seeds {
        for key in std::iter::once(seed.clone()).chain(bot_prompt::expand_session_key(&seed, &aliases)) {
            if !keys.contains(&key) {
                keys.push(key);
            }
        }
    }
    keys
}

/// The registered messaging principal among `keys`, an online one first.
fn principal(hub: &Hub, keys: &[String]) -> Option<(String, bool)> {
    let sessions = hub.store.sessions().ok()?;
    let registered = |key: &String, online: bool| sessions.iter().any(|s| &s.address.session_id == key && (s.online || !online));
    keys.iter().find(|k| registered(k, true)).map(|k| (k.clone(), true)).or_else(|| keys.iter().find(|k| registered(k, false)).map(|k| (k.clone(), false)))
}

/// The messaging principal of a runtime session.
pub(super) fn session_principal(hub: &Hub, session: u64) -> Option<String> {
    let ctx = hub.ctx.upgrade()?;
    principal(hub, &session_keys(hub, &ctx, session)).map(|(id, _)| id)
}

/// Where the bot's main conversation receives messages. A dsh conversation
/// is woken by dsh when it is not loaded; any other one has to be online.
pub(super) fn main_principal(hub: &Hub, bot: &Bot) -> Option<String> {
    let main = bot.main_session.as_ref()?;
    let ctx = hub.ctx.upgrade()?;
    let mut keys = expand(hub, &ctx, vec![main.session_id.clone()]);
    if let Some(id) = ctx.runtimes.find(&main.runtime, &main.session_id) {
        if ctx.runtimes.snapshot(id).is_some_and(|dto| dto["status"] == "exited") {
            // A restart can bring the same conversation back with a new
            // session id (same CLI thread). Follow the live successor instead
            // of dropping the message; `bots::follow_main_sessions` later
            // makes the roster pointer itself catch up. Only the successor's
            // keys are eligible, so an offline principal of the cold row can
            // never swallow a message.
            let successor = ctx.runtimes.resolve_live(&main.runtime, &main.session_id, &keys)?;
            let live_keys = session_keys(hub, &ctx, successor);
            let (id, online) = principal(hub, &live_keys)?;
            return (online || main.runtime == "dsh").then_some(id);
        }
        keys.extend(session_keys(hub, &ctx, id));
    }
    let (id, online) = principal(hub, &keys)?;
    (online || main.runtime == "dsh").then_some(id)
}

/// Identity keys a session's own `kode_sessions_send` can use as its source.
pub(super) fn report_source_keys(hub: &Hub, session: u64) -> Vec<String> {
    let mut keys = vec![format!("kode:runtime:gui:{session}")];
    if let Some(ctx) = hub.ctx.upgrade() {
        if let Some(dto) = ctx.runtimes.snapshot(session) {
            for field in ["runtime_session_id", "session_uuid", "native_thread_id"] {
                if let Some(key) = dto[field].as_str().filter(|v| !v.is_empty()) {
                    keys.push(key.to_owned());
                }
            }
        }
        if let Some(registered) = session_principal(hub, session) {
            keys.push(registered);
        }
    }
    keys.sort();
    keys.dedup();
    keys
}

/// Whether a session already wrote to the bot's main conversation since
/// `since` (the start of its turn). A helper's parent is included because it
/// can be an alias the roster pointer does not expand to on older hosts.
pub(super) fn reported_to_main(hub: &Hub, bot: &str, session: u64, since: u64) -> bool {
    let Ok((_, roster)) = bots::roster(hub) else { return false };
    let Some(bot) = roster.bots.iter().find(|b| b.id == bot) else { return false };
    let Some(main) = &bot.main_session else { return false };
    let Some(ctx) = hub.ctx.upgrade() else { return false };
    let mut targets = expand(hub, &ctx, vec![main.session_id.clone()]);
    let sources = report_source_keys(hub, session);
    let child = hub
        .ext
        .store
        .state(&format!("{HELPER_PREFIX}rt:{session}"))
        .ok()
        .flatten()
        .and_then(|v| v.as_str().map(str::to_owned));
    for key in child.into_iter().chain(sources.iter().cloned()) {
        if let Some(parent) = helper(hub, &key).and_then(|record| record["parent"].as_str().map(str::to_owned)) {
            targets.push(parent);
        }
    }
    if let Some(id) = main_principal(hub, bot) {
        targets.push(id);
    }
    targets.sort();
    targets.dedup();
    hub.store
        .last_report_any(&sources, &targets)
        .ok()
        .flatten()
        .is_some_and(|at| at >= since)
}

/// A principal for text Kode writes itself, registered offline so it never
/// shows up as a conversation to talk to.
pub(super) fn notice_principal(hub: &Hub, key: &str, title: &str) -> Option<String> {
    let id = format!("{NOTICE_PREFIX}{key}");
    if !valid_id(&id) {
        return None;
    }
    let token = hub.store.db_token(&id).ok()?;
    hub.store.register(RegisterRequest { session_id: id.clone(), title: title.into(), runtime: "kode".into(), owner_token: token }).ok()?;
    let _ = hub.store.offline(&id);
    Some(id)
}

/// A message title from a `【…】` heading, else `fallback`.
fn title_of(text: &str, fallback: &str) -> String {
    let heading = text.trim_start().strip_prefix('【').and_then(|rest| rest.split_once('】')).map(|(title, _)| title.trim());
    let title = heading.filter(|t| !t.is_empty()).unwrap_or(fallback);
    title.chars().filter(|c| !c.is_control()).take(MAX_TITLE_CHARS).collect()
}

fn clip(text: &str) -> String {
    let mut end = text.len().min(MAX_CONTENT_BYTES);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_owned()
}

pub(super) fn notify_create_failure(hub: &Hub, parent: &str, key: &str, result: &Value) {
    let title = result["title"].as_str().unwrap_or("子会话");
    let error = result["last_turn_error"].as_str().unwrap_or("原因未知");
    let text = format!("【子会话受阻 · {title}】启动失败。\n{error}");
    if let Some(source) = notice_principal(hub, key, "Kode 通知") {
        send(hub, &source, parent, "子会话启动失败".into(), &text, key, None);
    }
}

fn idempotency(key: &str) -> String {
    let key: String = key.chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-') { c } else { '-' }).take(128).collect();
    if valid_id(&key) { key } else { format!("relay-{}", uuid::Uuid::new_v4().simple()) }
}

fn send(hub: &Hub, source: &str, target: &str, title: String, content: &str, key: &str, in_reply_to: Option<String>) -> Option<Message> {
    let request = SendRequest {
        relation: None,
        source: Some(source.into()),
        target: Address { node_id: hub.node_id().into(), session_id: target.into() },
        content: clip(content),
        title: Some(title),
        idempotency_key: idempotency(key),
        in_reply_to,
        // Queue behind the conversation's current turn instead of steering it.
        interrupt: false,
        ttl_seconds: 86_400,
    };
    match hub.send(source, request) {
        Ok(message) => Some(message),
        Err(e) => {
            tracing::debug!(error=%e, "bot message not sent over session messaging");
            None
        }
    }
}

/// Post `text` to the bot's main conversation as a session message: from the
/// conversation it is about when there is one (a reply when that session is
/// a helper the main conversation dispatched), else from Kode's notice
/// principal for the bot. `None` when messaging cannot carry it; a message
/// about the main conversation itself is never sent.
pub(super) fn post_to_main(hub: &Hub, bot: &Bot, text: &str, key: &str, from: Option<u64>) -> Option<Message> {
    let main = main_principal(hub, bot)?;
    let source = match from.and_then(|session| session_principal(hub, session)) {
        Some(source) => source,
        None => notice_principal(hub, &format!("bot:{}", bot.id), "Kode 通知")?,
    };
    if source == main {
        return None;
    }
    let in_reply_to = helper(hub, &source).filter(|h| h["parent"].as_str() == Some(&main)).and_then(|h| h["assignment"].as_str().map(str::to_owned));
    send(hub, &source, &main, title_of(text, "Kode 通知"), text, key, in_reply_to)
}

/// Send a remote task's completion with a stable task principal so the
/// digest gate can recover the linked remote session from the board.
pub(super) fn post_remote_task_report(hub: &Hub, bot_id: &str, task: &str, text: &str, key: &str) -> Option<Message> {
    let (_, roster) = super::super::bots::roster(hub).ok()?;
    let bot = roster.bots.iter().find(|bot| bot.id == bot_id)?;
    let main = main_principal(hub, bot)?;
    let source = notice_principal(hub, &format!("task:{task}"), "Kode 通知")?;
    send(hub, &source, &main, title_of(text, "Kode 通知"), text, key, None)
}

/// A watch run for the bot, sent to its main conversation from the watch's
/// notice principal.
pub(super) fn post_run(hub: &Hub, bot: &Bot, watch: &str, name: &str, text: &str, run: &str) -> Option<Message> {
    let main = main_principal(hub, bot)?;
    let title: String = format!("关注 · {name}").chars().take(MAX_TITLE_CHARS).collect();
    let source = notice_principal(hub, &format!("watch:{watch}"), &title)?;
    send(hub, &source, &main, title, text, &format!("watch.{run}"), None)
}

/// Whether a message has reached its conversation yet.
pub(super) fn delivered(hub: &Hub, message: &str) -> bool {
    hub.store.get(message).ok().flatten().is_none_or(|m| !matches!(m.status, Status::Queued | Status::Received | Status::Delivering))
}

// ---- helpers a bot dispatched -------------------------------------------

/// Remember that `child` works for `parent`, which assigned it with message
/// `assignment`; `runtime_id` lets session events find it.
pub(super) fn remember_helper(hub: &Hub, child: &str, parent: &str, assignment: &str, title: &str, runtime_id: Option<u64>) {
    let now = crate::now_ms();
    let record = json!({"parent": parent, "assignment": assignment, "title": title, "created": now});
    let _ = hub.ext.store.set_state(&format!("{HELPER_PREFIX}{child}"), &record);
    if let Some(id) = runtime_id {
        let _ = hub.ext.store.set_state(&format!("{HELPER_PREFIX}rt:{id}"), &json!(child));
    }
}

fn helper(hub: &Hub, child: &str) -> Option<Value> {
    hub.ext.store.state(&format!("{HELPER_PREFIX}{child}")).ok().flatten()
}

fn helper_assigned_at(record: &Value) -> u64 {
    // Older records kept the original assignment time in created and
    // advanced synced on every event, even when a report already existed.
    record["created"].as_u64().or_else(|| record["synced"].as_u64()).unwrap_or(0)
}

fn helper_reported_since(hub: &Hub, session: u64, child: &str, parent: &str, since: u64) -> bool {
    let mut sources = report_source_keys(hub, session);
    sources.push(child.to_owned());
    let mut targets = vec![parent.to_owned()];
    if let Some(ctx) = hub.ctx.upgrade() {
        sources = expand(hub, &ctx, sources);
        targets = expand(hub, &ctx, targets);
    }
    hub.store.last_report_any(&sources, &targets).ok().flatten().is_some_and(|at| at >= since)
}

/// A session may have been a helper before it became a board task. Closed and
/// cancelled tasks still own that history, so they must not fall back to the
/// original helper relay after the task channel stops observing them.
fn session_has_task(hub: &Hub, session: u64) -> bool {
    hub.ext.store.has_any_session_task(session).is_ok_and(|found| found)
}

const FINAL_MESSAGE_ID_MAX_BYTES: usize = 256;
const HANDLED_FINAL_MESSAGES_LIMIT: usize = 64;

fn remember_final_message(record: &mut Value, id: &str) {
    // The first version stored an unordered object. Honor its IDs on read
    // until the next write can replace it with an ordered, bounded window.
    let mut ids = record["handled_final_messages"].as_array().cloned().unwrap_or_default();
    ids.retain(|old| old != id);
    ids.push(json!(id));
    let excess = ids.len().saturating_sub(HANDLED_FINAL_MESSAGES_LIMIT);
    ids.drain(..excess);
    record["handled_final_messages"] = json!(ids);
}

/// A helper's turn ended: unless it already wrote back to the conversation
/// that dispatched it, its conclusion goes there as a reply to the
/// assignment. A turn that ended without one is reported as blocked instead,
/// so the parent is never left waiting for a conclusion that is not coming.
/// Helpers doing a board task report through the task instead.
pub(super) fn observe_helper(hub: &Hub, session: u64, topic: &str, payload: &Value) {
    let failed = topic == "session.turn_completed" && payload["outcome"] == "error";
    let exited = topic == "session.exited";
    let interrupted = topic == "session.turn_completed" && payload["outcome"] == "interrupted";
    let resume_failed = topic == "session.resume_failed";
    let idle = topic == "session.turn_completed" && payload["outcome"] == "idle";
    if !(failed || exited || idle || interrupted || resume_failed) || session_has_task(hub, session) {
        return;
    }
    if failed {
        let child = hub.ext.store.state(&format!("{HELPER_PREFIX}rt:{session}"))
            .ok().flatten().and_then(|v| v.as_str().map(str::to_owned))
            .or_else(|| session_principal(hub, session));
        let Some(child) = child else { return };
        let assignment = helper(hub, &child).and_then(|record| {
            Some((record["parent"].as_str()?.to_owned(), record["assignment"].as_str()?.to_owned()))
        }).or_else(|| super::super::session_archive::assignment(hub, &child).ok().flatten());
        if let Some((parent, assignment)) = assignment {
            let error = payload["error"].as_str().unwrap_or("原因未知");
            let turn = payload["turn_id"].as_str().unwrap_or("last");
            let text = format!("【子会话受阻】子会话「{child}」执行失败。
{error}");
            let key = format!("helper.error.{}", &super::store::digest(&format!("{session}:{turn}"))[..40]);
            send(hub, &child, &parent, "子会话受阻".into(), &text, &key, Some(assignment));
        }
        return;
    }
    let child = hub.ext.store.state(&format!("{HELPER_PREFIX}rt:{session}")).ok().flatten().and_then(|v| v.as_str().map(str::to_owned)).or_else(|| session_principal(hub, session));
    let Some(child) = child else { return };
    let Some(mut record) = helper(hub, &child) else { return };
    let (Some(parent), Some(assignment)) = (record["parent"].as_str().map(str::to_owned), record["assignment"].as_str().map(str::to_owned)) else { return };
    let state = format!("{HELPER_PREFIX}{child}");
    let snapshot = hub.ctx.upgrade().and_then(|ctx| ctx.runtimes.snapshot(session));
    let final_message_id = payload["final_message"]["id"].as_str().filter(|id| {
        idle && !id.is_empty() && id.len() <= FINAL_MESSAGE_ID_MAX_BYTES
            && snapshot.as_ref().is_some_and(|dto| dto["runtime"] == "dsh")
    });
    let handled = &record["handled_final_messages"];
    if final_message_id.is_some_and(|id| {
        handled.as_array().is_some_and(|ids| ids.iter().any(|prior| prior == id))
            || handled[id] == true
    }) {
        return;
    }
    let exit_key = format!("helper.{session}.exit");
    if !interrupted && !resume_failed {
        if record["exit_notified"] == true {
            return;
        }
        if hub.store.has_helper_exit(&child, &assignment).unwrap_or(false) {
            record["exit_notified"] = json!(true);
            let _ = hub.ext.store.set_state(&state, &record);
            return;
        }
        let assigned_at = helper_assigned_at(&record);
        let since = if exited {
            if record["reported"] == true || record["conclusion_relayed"] == true {
                return;
            }
            assigned_at
        } else {
            // The projector encodes the start timestamp in the turn ID.
            payload["turn_id"].as_str()
                .and_then(|turn| turn.strip_prefix(&format!("{session}:")))
                .and_then(|ts| ts.parse::<u64>().ok())
                .unwrap_or_else(|| record["last_idle_at"].as_u64().unwrap_or(assigned_at))
                .max(assigned_at)
        };
        if helper_reported_since(hub, session, &child, &parent, since) {
            record["reported"] = json!(true);
            if idle {
                record["last_idle_at"] = json!(crate::now_ms());
                if let Some(id) = final_message_id {
                    remember_final_message(&mut record, id);
                }
            }
            let _ = hub.ext.store.set_state(&state, &record);
            return;
        }
    }
    let said = payload["final_message"]["text"].as_str().map(str::to_owned).or_else(|| exited.then(|| hub.ext.store.last_final_message(session).ok().flatten().and_then(|m| m["text"].as_str().map(str::to_owned))).flatten()).unwrap_or_default();
    let said = said.trim();
    let base = record["title"].as_str().unwrap_or("子任务");
    let name = snapshot.and_then(|dto| dto["title"].as_str().map(str::to_owned)).unwrap_or_else(|| base.to_owned());
    let turn = payload["turn_id"].as_str().unwrap_or("last");
    // A receipt is keyed by the turn it answers, so deriving the same turn
    // again never repeats it. An exit names no turn and is sent once per
    // runtime session, even when the dispatcher sees multiple exit events.
    let (text, key) = if interrupted {
        let text = if payload["reason"] == "resume_failed" {
            resume_failed_text(base, &name, payload["error"].as_str().unwrap_or("原因未知"))
        } else {
            let resume = if crate::messaging::integrations::settings(hub).is_ok_and(|s| s.auto_resume_interrupted) { "应用启动后 Kode 会让它续跑，完成后会再回报" } else { "自动续跑已关闭，可以用 kode_sessions_send 让它继续" };
            format!("【子会话受阻 · {base}】应用重启打断了执行它的会话「{name}」的这一轮，它还没有结论。\n{resume}；如果它一直没有回报，请重新派发或自行接手。")
        };
        if payload["reason"] == "resume_failed" {
            let fingerprint = super::store::digest(payload["error"].as_str().unwrap_or_default())[..16].to_owned();
            (text, format!("helper.{session}.resume.{fingerprint}.{turn}"))
        } else {
            (text, format!("helper.{session}.{turn}"))
        }
    } else if resume_failed {
        let fingerprint = payload["fingerprint"].as_str().unwrap_or("unknown");
        let attempt = payload["attempt"].as_u64().unwrap_or(0);
        (
            resume_failed_text(base, &name, payload["error"].as_str().unwrap_or("原因未知")),
            format!("helper.{session}.resume.{fingerprint}.{attempt}"),
        )
    } else {
        let text = match (exited, said.is_empty()) {
            (true, true) => "（这个会话已经结束，没有留下结论。）".to_owned(),
            (true, false) => format!("（这个会话已经结束。）它最后说：\n{said}"),
            (false, true) => format!("【子会话受阻 · {base}】执行它的会话「{name}」结束了这一轮，但没有留下文字结论。\n请用 kode_sessions_send 问它结果，或重新派发。"),
            (false, false) => said.to_owned(),
        };
        let key = if exited { exit_key } else { format!("helper.{session}.{turn}") };
        (text, key)
    };
    let blocked = interrupted || resume_failed || (idle && said.is_empty());
    let title = if blocked { title_of(&text, "Kode 通知") } else { format!("回复：{base}").chars().take(MAX_TITLE_CHARS).collect() };
    if send(hub, &child, &parent, title, &text, &key, Some(assignment)).is_some() && !blocked {
        if exited {
            record["exit_notified"] = json!(true);
        } else {
            record["conclusion_relayed"] = json!(true);
            if let Some(id) = final_message_id {
                remember_final_message(&mut record, id);
            }
            record["last_idle_at"] = json!(crate::now_ms());
        }
        let _ = hub.ext.store.set_state(&state, &record);
    }
}

fn resume_failed_text(base: &str, name: &str, error: &str) -> String {
    format!("【子会话受阻 · {base}】应用重启后 Kode 试图让「{name}」继续被中断的这一轮，但没有成功：{error}\nKode 已记录这次失败；可以先用 kode_sessions_send 让它继续，或重新派发、自行接手。")
}

/// A Host could not continue a session that a restart had interrupted. The
/// attempt leaves no turn in the session's log, so it enters the event log
/// here and reaches the parent through the dispatcher like every turn end.
pub(in crate::messaging) fn resume_failed(
    hub: &Hub,
    session: u64,
    error: &str,
    boot: u64,
    attempt: u64,
) -> anyhow::Result<bool> {
    let error: String = error.chars().take(300).collect();
    let fingerprint = super::store::digest(&error)[..16].to_owned();
    if let Some(prior) = hub.ext.store.last_resume_failure(session)? {
        if prior["fingerprint"].as_str() == Some(fingerprint.as_str())
            && prior["attempt"].as_u64().unwrap_or(0) == attempt
        {
            return Ok(false);
        }
    }
    hub.ext.append(session, "session.resume_failed", json!({
        "error":error,
        "boot":boot,
        "fingerprint":fingerprint,
        "attempt":attempt,
    }))?;
    Ok(true)
}

/// A delegated session that is not running and has told its parent nothing
/// for this long is raised to the parent. One that went quiet longer ago
/// than `ORPHAN_WINDOW_MS` is history: its parent has moved on.
const ORPHAN_MS: u64 = 10 * 60_000;
const ORPHAN_WINDOW_MS: u64 = 24 * 3_600_000;

/// Raise delegated sessions that no event will report any more: a turn that
/// ended while Kode was down, one that never started or is waiting on an
/// answer, and one still running but as quiet as a stalled board task. Each
/// is raised to its parent once per quiet stretch; a turn that later ends
/// normally reports itself through `observe_helper`.
pub(super) fn check(hub: &Hub, now: u64) {
    check_with(hub, now, now, ORPHAN_MS, ORPHAN_WINDOW_MS, super::tasks::STALL_MS);
}

pub(super) fn check_with(hub: &Hub, now: u64, host_now: u64, orphan_ms: u64, orphan_window_ms: u64, stall_ms: u64) {
    let Some(ctx) = hub.ctx.upgrade() else { return };
    let Ok(records) = hub.ext.store.states_with_prefix(HELPER_PREFIX) else { return };
    let (mut helpers, mut sessions) = (Vec::new(), HashMap::<String, Vec<u64>>::new());
    for (key, value) in records {
        match key.strip_prefix(HELPER_PREFIX).and_then(|rest| rest.strip_prefix("rt:")).and_then(|id| id.parse::<u64>().ok()) {
            Some(id) => {
                if let Some(child) = value.as_str() {
                    sessions.entry(child.to_owned()).or_default().push(id);
                }
            }
            None => helpers.push((key.strip_prefix(HELPER_PREFIX).unwrap_or_default().to_owned(), value)),
        }
    }
    let ids: Vec<u64> = sessions.values().flatten().copied().collect();
    let activity = ctx.runtimes.activity(&ids);
    for (child, mut record) in helpers {
        let (Some(parent), Some(assignment)) = (record["parent"].as_str().map(str::to_owned), record["assignment"].as_str().map(str::to_owned)) else { continue };
        let Some(ids) = sessions.get(&child) else { continue };
        // A helper that ever did a board task is raised through the task instead.
        if record["exit_notified"] == true || ids.iter().any(|id| session_has_task(hub, *id)) {
            continue;
        }
        // A session whose Host is offline or whose process is gone is not running, whatever its last status said.
        let live: Vec<Value> = ids
            .iter()
            .filter_map(|id| ctx.runtimes.snapshot_at(*id, host_now))
            .filter(|dto| dto["status"] != "exited" && dto["runtime_online"] == true && (dto["native_process_id"].is_null() || dto["owner_alive"] == true))
            .collect();
        let latest = ids.iter().filter_map(|id| hub.ext.store.last_lifecycle_event(*id).ok().flatten()).max_by_key(|event| event.seq);
        // Archiving stops a session as housekeeping; it is not news for the parent.
        if latest.as_ref().is_some_and(|event| super::watch_spec::is_lifecycle_exit(&event.kind, &event.payload)) {
            continue;
        }
        let state = format!("{HELPER_PREFIX}{child}");
        // A turn that ended reached the parent through `observe_helper`.
        let told = latest.as_ref().is_some_and(|event| matches!(event.kind.as_str(), "session.turn_completed" | "session.exited" | "session.resume_failed"));
        let base = record["title"].as_str().unwrap_or("子任务").to_owned();
        let name = live.first().and_then(|dto| dto["title"].as_str()).unwrap_or(base.as_str());
        let nudged = record["nudged"].as_u64().unwrap_or(0);
        let (text, key) = if live.iter().any(|dto| dto["status"] == "busy") && latest.as_ref().is_none_or(|event| event.kind != "session.awaiting") {
            // Running but quiet for as long as a board task may be before it is raised.
            let Some(last_active) = ids.iter().filter_map(|id| activity.get(id)).map(|a| a.last_active_at).max() else { continue };
            if now.saturating_sub(last_active) < stall_ms || now.saturating_sub(nudged) < stall_ms {
                continue;
            }
            let hours = now.saturating_sub(last_active) / 3_600_000;
            let text = format!("【子会话卡住 · {base}】执行它的会话「{name}」正在运行，但已经 {hours} 小时没有动静。\n请用 kode_sessions_send 问问进展或换个办法推进；需要用户的话请告诉用户。");
            (text, format!("helper.{}.stall.{now}", ids[0]))
        } else {
            let quiet_since = latest.as_ref().map_or(0, |event| event.ts).max(record["created"].as_u64().or_else(|| record["synced"].as_u64()).unwrap_or(0));
            let quiet = now.saturating_sub(quiet_since);
            if told || quiet < orphan_ms || quiet > orphan_window_ms || record["orphan"].as_u64() == Some(quiet_since) {
                continue;
            }
            record["orphan"] = json!(quiet_since);
            let minutes = now.saturating_sub(quiet_since) / 60_000;
            let text = match latest.as_ref().filter(|event| event.kind == "session.awaiting") {
                Some(event) => format!("【子会话无回报 · {base}】执行它的会话「{name}」在等人处理，已经 {minutes} 分钟没有进展：{}\n能直接回答的，用 kode_sessions_send 回复它；需要用户决定的，请告诉用户。", event.payload["summary"].as_str().unwrap_or_default()),
                None => format!("【子会话无回报 · {base}】执行它的会话「{name}」已经 {minutes} 分钟没有运行，也没有就这项委派作出回报。\n它可能被应用重启打断，或一直没有开始；请用 kode_sessions_send 询问进展，或重新派发、自行接手。"),
            };
            (text, format!("helper.{}.orphan.{quiet_since}", ids[0]))
        };
        // The watermark also bounds a reminder whose parent can no longer receive it.
        record["nudged"] = json!(now);
        let _ = hub.ext.store.set_state(&state, &record);
        send(hub, &child, &parent, title_of(&text, "Kode 通知"), &text, &key, Some(assignment));
    }
}

// ---- worktree reminders ---------------------------------------------------

/// Where a pending worktree state should be decided: the parent/main
/// conversation of a delegated child, rather than waking that child into a
/// new turn. `None` keeps the original independent-session behaviour.
pub(super) fn worktree_decision_target(hub: &Hub, session: u64) -> Option<(String, &'static str)> {
    let tasks = hub.ext.store.tasks_by_session(session).unwrap_or_default();
    if let Some(bot) = tasks.iter().find(|task| task.kind == BotTaskKind::Task.as_str()).map(|task| task.bot.as_str()) {
        let (_, roster) = bots::roster(hub).ok()?;
        let bot = roster.bots.iter().find(|row| row.id == bot)?;
        return main_principal(hub, bot).map(|target| (target, "这个会话在任务板上，由主会话跟进"));
    }
    // A helper that sent its conclusion back is done; a reminder addressed to
    // it would only start another turn for work the parent must decide on.
    let child = hub
        .ext
        .store
        .state(&format!("{HELPER_PREFIX}rt:{session}"))
        .ok()
        .flatten()
        .and_then(|v| v.as_str().map(str::to_owned))
        .or_else(|| session_principal(hub, session))?;
    let record = helper(hub, &child)?;
    let parent = record["parent"].as_str()?.to_owned();
    (record["reported"] == true || helper_reported_since(hub, session, &child, &parent, helper_assigned_at(&record)))
        .then(|| (parent, "这个会话是委派的，且已经向父会话汇报完成"))
}

/// A turn ended in a linked worktree whose work has not come back to the
/// primary checkout: remind that conversation once per worktree state, unless
/// it is a delegated child that already reported - then the parent decides.
pub(super) fn remind_worktree(hub: &Arc<Hub>, session: u64, topic: &str, payload: &Value) {
    if topic != "session.turn_completed" || payload["outcome"] != "idle" {
        return;
    }
    let Some(ctx) = hub.ctx.upgrade() else { return };
    let Some(dto) = ctx.runtimes.snapshot(session) else { return };
    let Some(cwd) = dto["execution_cwd"].as_str().or_else(|| dto["cwd"].as_str()).map(std::path::PathBuf::from) else { return };
    // Most turns run outside linked worktrees; tell without spawning git.
    if worktrees::linked_root(&cwd).is_none() {
        return;
    }
    let hub = hub.clone();
    tokio::task::spawn_blocking(move || {
        let Some((key, text)) = worktrees::idle_reminder(&hub, &cwd) else { return };
        let Some(source) = notice_principal(&hub, "worktree", "Worktree 提醒") else { return };
        let rid = format!("worktree.{}", &super::store::digest(&key)[..40]);
        if let Some((target, why)) = worktree_decision_target(&hub, session) {
            let summary = format!("{text}\n（没有再次唤醒执行会话：{why}。请决定是否合入并清理这个 worktree。）");
            // Never lose a real pending merge: if the parent cannot receive
            // the summary, fall through to the original child reminder.
            if send(&hub, &source, &target, title_of(&summary, "Worktree 提醒"), &summary, &format!("{rid}.summary"), None).is_some() {
                return;
            }
        }
        let Some(target) = session_principal(&hub, session) else { return };
        if send(&hub, &source, &target, title_of(&text, "Worktree 提醒"), &text, &rid, None).is_none() {
            tracing::warn!(session, %rid, "worktree reminder could not be delivered");
        }
    });
}
