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
    bots::Bot,
    model::{valid_id, Address, Message, RegisterRequest, SendRequest, Status, MAX_CONTENT_BYTES, MAX_TITLE_CHARS},
    worktrees, Hub,
};
use serde_json::{json, Value};
use std::sync::Arc;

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
    let aliases = bot_prompt::build_session_aliases(&index, &ctx.runtimes.snapshots());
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
fn main_principal(hub: &Hub, bot: &Bot) -> Option<String> {
    let main = bot.main_session.as_ref()?;
    let ctx = hub.ctx.upgrade()?;
    let mut keys = expand(hub, &ctx, vec![main.session_id.clone()]);
    if let Some(id) = ctx.runtimes.find(&main.runtime, &main.session_id) {
        // An exited session is not an unloaded dsh conversation: no runtime
        // will claim a message addressed to it.
        if ctx.runtimes.snapshot(id).is_some_and(|dto| dto["status"] == "exited") {
            return None;
        }
        keys.extend(session_keys(hub, &ctx, id));
    }
    let (id, online) = principal(hub, &keys)?;
    (online || main.runtime == "dsh").then_some(id)
}

/// A principal for text Kode writes itself, registered offline so it never
/// shows up as a conversation to talk to.
fn notice_principal(hub: &Hub, key: &str, title: &str) -> Option<String> {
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

fn idempotency(key: &str) -> String {
    let key: String = key.chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-') { c } else { '-' }).take(128).collect();
    if valid_id(&key) { key } else { format!("relay-{}", uuid::Uuid::new_v4().simple()) }
}

fn send(hub: &Hub, source: &str, target: &str, title: String, content: &str, key: &str, in_reply_to: Option<String>) -> Option<Message> {
    let request = SendRequest {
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
    let record = json!({"parent": parent, "assignment": assignment, "title": title, "synced": crate::now_ms()});
    let _ = hub.ext.store.set_state(&format!("{HELPER_PREFIX}{child}"), &record);
    if let Some(id) = runtime_id {
        let _ = hub.ext.store.set_state(&format!("{HELPER_PREFIX}rt:{id}"), &json!(child));
    }
}

fn helper(hub: &Hub, child: &str) -> Option<Value> {
    hub.ext.store.state(&format!("{HELPER_PREFIX}{child}")).ok().flatten()
}

/// A helper's turn ended: unless it already wrote back to the conversation
/// that dispatched it, its conclusion goes there as a reply to the
/// assignment. Helpers doing a board task report through the task instead.
pub(super) fn observe_helper(hub: &Hub, session: u64, topic: &str, payload: &Value) {
    let ended = match topic {
        "session.turn_completed" => payload["outcome"] == "idle",
        "session.exited" => true,
        _ => false,
    };
    if !ended || hub.ext.store.tasks_by_session(session).is_ok_and(|tasks| !tasks.is_empty()) {
        return;
    }
    let child = hub.ext.store.state(&format!("{HELPER_PREFIX}rt:{session}")).ok().flatten().and_then(|v| v.as_str().map(str::to_owned)).or_else(|| session_principal(hub, session));
    let Some(child) = child else { return };
    let Some(mut record) = helper(hub, &child) else { return };
    let (Some(parent), Some(assignment)) = (record["parent"].as_str().map(str::to_owned), record["assignment"].as_str().map(str::to_owned)) else { return };
    let synced = record["synced"].as_u64().unwrap_or(0);
    let now = crate::now_ms();
    record["synced"] = json!(now);
    let _ = hub.ext.store.set_state(&format!("{HELPER_PREFIX}{child}"), &record);
    if hub.store.last_sent(&child, &parent).ok().flatten().is_some_and(|at| at >= synced) {
        return;
    }
    let said = payload["final_message"]["text"].as_str().map(str::to_owned).or_else(|| hub.ext.store.last_final_message(session).ok().flatten().and_then(|m| m["text"].as_str().map(str::to_owned))).unwrap_or_default();
    let said = said.trim();
    let text = match (topic, said.is_empty()) {
        ("session.exited", true) => "（这个会话已经结束，没有留下结论。）".to_owned(),
        ("session.exited", false) => format!("（这个会话已经结束。）它最后说：\n{said}"),
        (_, true) => return,
        (_, false) => said.to_owned(),
    };
    let base = record["title"].as_str().unwrap_or("子任务");
    let title: String = format!("回复：{base}").chars().take(MAX_TITLE_CHARS).collect();
    send(hub, &child, &parent, title, &text, &format!("helper.{session}.{now}"), Some(assignment));
}

// ---- worktree reminders ---------------------------------------------------

/// A turn ended in a linked worktree whose work has not come back to the
/// primary checkout: remind that conversation once per worktree state.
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
        let Some(target) = session_principal(&hub, session) else { return };
        let Some(source) = notice_principal(&hub, "worktree", "Worktree 提醒") else { return };
        send(&hub, &source, &target, title_of(&text, "Worktree 提醒"), &text, &format!("worktree.{}", &super::store::digest(&key)[..40]), None);
    });
}
