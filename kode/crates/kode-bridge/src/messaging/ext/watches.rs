//! Bot watches ("关注"): a bot wakes up on events or at set times.
//!
//! One dispatcher follows the durable extension event log (session turns,
//! file/Git changes from [`fswatch`], events extensions publish) and a clock
//! for time triggers ([`schedule`]), matches each event against enabled
//! watches, folds bursts per watch, and runs the bot in its main
//! conversation, so the user follows one conversation per bot. The run
//! arrives there as a session message from the watch (see [`super::relay`]);
//! without messaging its text is typed in. Only a bot
//! without a main conversation gets a session of the watch's own - in dsh when
//! it is up, else in the GUI runtime - which later runs continue while it
//! stays open. The run's first completed turn
//! after its task is its result; the run log is
//! the bot's 动态 feed. Loops are cut three ways: run sessions never trigger
//! watches, a bot's own file edits do not wake it again, and every watch has
//! an hourly budget.
use super::{
    caller, ctx, deliver_initial, fswatch::FsWatch, schedule::Cron, store::{RunRecord, WatchRecord}, watch_spec::{self, Spec},
    Error, Gateway, Result,
};
use chrono::{DateTime, Local, TimeZone};
use kode_protocol::BotWatchRunStatus as RunStatus;
use crate::messaging::Hub;
use axum::{
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc},
    time::{Duration, Instant},
};

const MAX_BATCH: usize = 20;
const HOUR_MS: u64 = 3_600_000;
/// A run's own edits keep arriving for a moment after it finishes.
const SELF_QUIET: Duration = Duration::from_secs(10);
const RETRY: Duration = Duration::from_secs(15);
const SUMMARY_CHARS: usize = 4000;
const AWAITING_NOTICES: &str = "watch_awaiting_notices";
const MAX_PUBLISH_BYTES: usize = 16 * 1024;
/// Extra 30 s waits for a run session to start (about three minutes in all).
const START_PATIENCE: usize = 5;
/// A time trigger missed while Kode was off runs once if it is this recent.
const CATCH_UP_MS: i64 = 12 * 3_600_000;
/// How often stalled and late tasks, and held notifications, are looked at.
const TASK_CHECK: Duration = Duration::from_secs(60);
/// A run posted to the main conversation is retired when its message has not
/// been claimed for this long; otherwise it holds every watch of the bot back.
#[cfg(not(test))]
const RUN_DELIVERY_PATIENCE_MS: u64 = 90_000;
#[cfg(test)]
const RUN_DELIVERY_PATIENCE_MS: u64 = 1_000;
/// Wire spellings of the shared bot watch run lifecycle (store.rs stays untouched).
const RUN_STARTING: &str = RunStatus::Starting.as_str();
const RUN_RUNNING: &str = RunStatus::Running.as_str();
const RUN_NEEDS_USER: &str = RunStatus::NeedsUser.as_str();
const RUN_COMPLETED: &str = RunStatus::Completed.as_str();
const RUN_FAILED: &str = RunStatus::Failed.as_str();

/// Shared between the dispatcher and the API.
pub struct Signals {
    pub wake: tokio::sync::Notify,
    dirty: std::sync::atomic::AtomicBool,
    /// Bumped on every change a viewer should see (watches, runs).
    revision: tokio::sync::watch::Sender<u64>,
    /// Watches the user asked to run now.
    manual: parking_lot::Mutex<Vec<String>>,
}
impl Default for Signals {
    fn default() -> Self {
        Self { wake: Default::default(), dirty: true.into(), revision: tokio::sync::watch::channel(0).0, manual: Default::default() }
    }
}
impl Signals {
    /// Bump the viewer revision and publish a lightweight semantic event so
    /// bridge consumers can tell that the board changed without polling.
    pub(super) fn changed(&self, hub: &Hub) {
        let mut revision = 0;
        self.revision.send_modify(|r| {
            *r += 1;
            revision = *r;
        });
        // The revision sender's lock is released before touching the bus.
        if let Some(ctx) = hub.ctx.upgrade() {
            ctx.bus.emit(crate::EventEnvelope::new(
                0,
                "bot.board.updated",
                json!({"revision": revision, "event_cursor": hub.ext.store.latest_seq()}),
            ));
        }
    }
    fn reload(&self, hub: &Hub) {
        self.dirty.store(true, Ordering::Relaxed);
        self.changed(hub);
        self.wake.notify_one();
    }
}

struct Watch {
    id: String,
    bot: String,
    spec: Spec,
}

struct Batch {
    events: Vec<(String, Value)>,
    dropped: usize,
    due: Instant,
}

#[derive(Default)]
struct Dispatcher {
    watches: Vec<Watch>,
    pending: HashMap<String, Batch>,
    /// Bot → workspaces its runs are editing (`None` = still running).
    busy: HashMap<String, Vec<(PathBuf, Option<Instant>)>>,
    /// Time triggers: watch → (cron, next time it fires).
    clocks: HashMap<String, (String, DateTime<Local>)>,
    /// When stalled and late tasks were last looked for.
    checked: Option<Instant>,
}

pub fn spawn(hub: Arc<Hub>) {
    tokio::spawn(async move {
        let weak = Arc::downgrade(&hub);
        let fs = Arc::new(FsWatch::new(Arc::new(move |topic: &str, payload| {
            if let Some(hub) = weak.upgrade() {
                if let Err(e) = hub.ext.append(0, topic, payload) {
                    tracing::warn!(error=%e, "file event not recorded");
                }
            }
        })));
        let gateway = &hub.ext;
        let mut cursor = match gateway.store.state("watch_cursor") {
            Ok(Some(value)) => value.as_u64().unwrap_or(0),
            _ => gateway.store.latest_seq(),
        };
        let mut latest = gateway.latest.subscribe();
        let mut stop = gateway.stop_signal();
        let mut state = Dispatcher::default();
        recover(&hub, &mut state);
        while !gateway.stopped.load(Ordering::Acquire) && !*stop.borrow() {
            if gateway.watches.dirty.swap(false, Ordering::Relaxed) {
                state.reload(gateway, &fs);
            }
            for id in std::mem::take(&mut *gateway.watches.manual.lock()) {
                let batch = state.pending.entry(id).or_insert_with(|| Batch { events: vec![], dropped: 0, due: Instant::now() });
                batch.events.push(("manual".into(), json!({})));
                batch.due = Instant::now();
            }
            latest.borrow_and_update();
            if let Err(e) = follow(&hub, &mut state, &mut cursor).await {
                tracing::warn!(error=%e, "bot watch dispatch failed");
            }
            state.tick_clocks(gateway, Local::now());
            if state.checked.map_or(true, |at| at.elapsed() >= TASK_CHECK) {
                state.checked = Some(Instant::now());
                super::tasks::check(&hub, crate::now_ms());
                super::relay::check(&hub, crate::now_ms());
                super::attention::release_held(&hub);
                // Declarative dispatch claims queued/DAG-blocked work; the
                // remote watcher folds incremental `after_seq` history into
                // the task board. Both ticks are bounded and self-logging.
                let stopped = tokio::select! {
                    _ = stop.changed() => true,
                    res = tokio::time::timeout(Duration::from_secs(30), async {
                        super::scheduler::tick(&hub).await;
                        super::remote_watch::tick(&hub).await;
                    }) => {
                        if res.is_err() {
                            tracing::debug!("bot orchestration tick timed out");
                        }
                        false
                    }
                };
                if stopped {
                    return;
                }
            }
            fire(&hub, &mut state).await;
            let clock = state.clocks.values().map(|(_, next)| (*next - Local::now()).to_std().unwrap_or_default()).min();
            let wait = state.pending.values().map(|b| b.due.saturating_duration_since(Instant::now())).chain(clock).min().unwrap_or(Duration::MAX).min(Duration::from_secs(60));
            tokio::select! {
                _ = stop.changed() => return,
                changed = latest.changed() => if changed.is_err() { return },
                _ = tokio::time::sleep(wait) => {}
                _ = gateway.watches.wake.notified() => {}
                _ = gateway.wake.notified() => {}
            }
        }
    });
}

impl Dispatcher {
    fn reload(&mut self, gateway: &Gateway, fs: &Arc<FsWatch>) {
        let records = gateway.store.watches().unwrap_or_else(|e| {
            tracing::warn!(error=%e, "bot watches unreadable");
            vec![]
        });
        self.watches = records
            .into_iter()
            .filter(|w| w.enabled)
            .filter_map(|w| Some(Watch { spec: serde_json::from_value(w.spec).ok()?, id: w.id, bot: w.bot }))
            .collect();
        let live: HashSet<&str> = self.watches.iter().map(|w| w.id.as_str()).collect();
        self.pending.retain(|id, _| live.contains(id.as_str()));
        let roots = self
            .watches
            .iter()
            .filter(|w| w.spec.on.topic.starts_with("fs.") || w.spec.on.topic.starts_with("git."))
            .filter_map(|w| w.spec.on.conditions.get("workspace")?.as_str().map(PathBuf::from))
            .map(|p| std::fs::canonicalize(&p).map(|c| kode_core::pty::simplify_windows_path(&c)).unwrap_or(p))
            .collect();
        fs.sync(roots);
        self.reload_clocks(gateway, Local::now());
    }

    /// Next firing time of every time trigger. A slot missed while Kode was
    /// off runs once now if it is recent; older ones are skipped.
    fn reload_clocks(&mut self, gateway: &Gateway, now: DateTime<Local>) {
        let mut clocks = HashMap::new();
        for watch in &self.watches {
            let Some(expr) = watch.spec.cron() else { continue };
            if let Some(kept) = self.clocks.get(&watch.id).filter(|(old, _)| old == expr) {
                clocks.insert(watch.id.clone(), kept.clone());
                continue;
            }
            let Ok(cron) = Cron::parse(expr) else { continue };
            let key = format!("schedule:{}", watch.id);
            let last = gateway.store.state(&key).ok().flatten().and_then(|v| v.as_i64()).and_then(|ms| Local.timestamp_millis_opt(ms).single());
            if let Some(slot) = last.and_then(|last| cron.next_after(last)).filter(|slot| *slot <= now) {
                if (now - slot).num_milliseconds() <= CATCH_UP_MS {
                    let batch = self.pending.entry(watch.id.clone()).or_insert_with(|| Batch { events: vec![], dropped: 0, due: Instant::now() });
                    batch.events.push(("schedule".into(), json!({"cron":expr,"scheduled_at":slot.timestamp_millis(),"missed":true})));
                    batch.due = Instant::now();
                }
            }
            if last.is_none() || last.is_some_and(|last| cron.next_after(last).is_some_and(|slot| slot <= now)) {
                let _ = gateway.store.set_state(&key, &json!(now.timestamp_millis()));
            }
            if let Some(next) = cron.next_after(now) {
                clocks.insert(watch.id.clone(), (expr.to_owned(), next));
            }
        }
        self.clocks = clocks;
    }

    fn tick_clocks(&mut self, gateway: &Gateway, now: DateTime<Local>) {
        let Self { clocks, pending, .. } = self;
        for (id, (expr, next)) in clocks.iter_mut() {
            if *next > now {
                continue;
            }
            let batch = pending.entry(id.clone()).or_insert_with(|| Batch { events: vec![], dropped: 0, due: Instant::now() });
            batch.events.push(("schedule".into(), json!({"cron":expr,"scheduled_at":next.timestamp_millis()})));
            batch.due = Instant::now();
            let _ = gateway.store.set_state(&format!("schedule:{id}"), &json!(now.timestamp_millis()));
            *next = Cron::parse(expr).ok().and_then(|cron| cron.next_after(now)).unwrap_or(now + chrono::Duration::days(1));
        }
    }

    /// Is this file event the bot's own run at work?
    fn own_edit(&mut self, bot: &str, workspace: &str) -> bool {
        let now = Instant::now();
        let Some(list) = self.busy.get_mut(bot) else { return false };
        list.retain(|(_, until)| until.map_or(true, |at| at > now));
        let path = Path::new(workspace);
        list.iter().any(|(root, _)| path.starts_with(root) || root.starts_with(path))
    }

    fn settle(&mut self, bot: &str, workspace: Option<&str>) {
        let Some(workspace) = workspace else { return };
        if let Some(list) = self.busy.get_mut(bot) {
            for (root, until) in list.iter_mut() {
                if root.as_os_str() == workspace && until.is_none() {
                    *until = Some(Instant::now() + SELF_QUIET);
                    return;
                }
            }
        }
    }
}

/// Runs open across a restart: still-running sessions keep being followed
/// (the log cursor is durable); ones that never started or vanished end.
fn recover(hub: &Hub, state: &mut Dispatcher) {
    let Ok(runs) = hub.ext.store.open_runs() else { return };
    let ctx = hub.ctx.upgrade();
    for run in runs {
        let alive = run.session_id.zip(ctx.as_ref()).and_then(|(id, ctx)| ctx.runtimes.snapshot(id)).is_some_and(|dto| dto["status"] != "exited");
        if alive {
            if let Some(workspace) = &run.workspace {
                state.busy.entry(run.bot.clone()).or_default().push((workspace.into(), None));
            }
        } else if crate::now_ms().saturating_sub(run.started) > 120_000 {
            let _ = hub.ext.store.finish_run(&run.id, RUN_FAILED, "", Some("Kode 重启时这次运行没有在继续"));
            replace_awaiting_notice(hub, &run, None);
        }
    }
}

async fn follow(hub: &Arc<Hub>, state: &mut Dispatcher, cursor: &mut u64) -> anyhow::Result<()> {
    let gateway = &hub.ext;
    let start = *cursor;
    loop {
        let batch = gateway.store.events(*cursor, None, None, 500)?;
        for event in &batch {
            *cursor = event.seq;
            if event.session_id != 0 {
                super::relay::remind_worktree(hub, event.session_id, &event.kind, &event.payload);
            }
            observe(hub, state, event);
        }
        if batch.len() < 500 {
            break;
        }
    }
    if *cursor != start {
        gateway.store.set_state("watch_cursor", &json!(*cursor))?;
    }
    Ok(())
}

fn observe(hub: &Hub, state: &mut Dispatcher, event: &super::store::Event) {
    let (session, topic, payload) = (event.session_id, event.kind.as_str(), &event.payload);
    // Defense in depth: legacy ext_events rows, or a projector on an older
    // build, may still carry a lifecycle exit. Skip it before task/relay
    // observers can turn it into a message to the bot's main conversation.
    if super::watch_spec::is_lifecycle_exit(topic, payload) {
        return;
    }
    let report = payload["final_message"]["text"].as_str().filter(|text| !text.trim().is_empty());
    let gateway = &hub.ext;
    let payload = if session == 0 {
        payload.clone()
    } else {
        super::tasks::observe(hub, session, topic, payload, event.seq);
        super::relay::observe_helper(hub, session, topic, payload);
        // A turn a restart cut off has no result to act on. The task board
        // and the helper relay have reported it; a watch waits for the
        // continued turn instead of running on the interruption.
        if topic == "session.turn_completed" && payload["outcome"] == "interrupted" {
            return;
        }
        if let Ok(Some(run)) = gateway.store.run_by_session(session) {
            // A main conversation hosts runs between ordinary turns; once its
            // run is done it is watched like any other conversation.
            if run.finished.is_none() || main_owner(hub, session).is_none() {
                follow_run(hub, state, &run, event);
                return;
            }
        }
        if !matches!(topic, "session.turn_completed" | "session.awaiting" | "session.exited") {
            return;
        }
        if topic == "session.exited" && report.is_none()
            && hub.ctx.upgrade().and_then(|ctx| ctx.runtimes.snapshot(session))
                .is_some_and(|dto| empty_gui_exit(hub, session, &dto))
        {
            return;
        }
        enrich(hub, session, payload, topic == "session.exited")
    };
    let workspace = payload["workspace"].as_str().map(str::to_owned);
    // A bot's own main conversation never wakes that bot: run results are
    // posted there, and its replies must not start another run.
    let own_bot = if session == 0 { None } else { main_owner(hub, session) };
    if topic == "session.turn_completed" && payload["outcome"] == "idle" {
        if let (Some(bot), Some(text)) = (own_bot.as_deref(), report) {
            let key = payload["turn_id"].as_str().map(str::to_owned).unwrap_or_else(|| format!("event-{}", event.seq));
            super::attention::notify_report(hub, bot, &key, text, session);
        }
    }
    for index in 0..state.watches.len() {
        let watch = &state.watches[index];
        if !watch.spec.matches(topic, &payload) || own_bot.as_deref() == Some(watch.bot.as_str()) {
            continue;
        }
        let (id, bot, coalesce) = (watch.id.clone(), watch.bot.clone(), watch.spec.policy.coalesce_secs);
        if (topic.starts_with("fs.") || topic.starts_with("git.")) && workspace.as_deref().is_some_and(|w| state.own_edit(&bot, w)) {
            continue;
        }
        let batch = state.pending.entry(id).or_insert_with(|| Batch { events: vec![], dropped: 0, due: Instant::now() + Duration::from_secs(coalesce) });
        if batch.events.len() >= MAX_BATCH {
            batch.events.remove(0);
            batch.dropped += 1;
        }
        batch.events.push((topic.to_owned(), payload.clone()));
    }
}

pub(super) fn empty_gui_exit(hub: &Hub, id: u64, dto: &Value) -> bool {
    let store = &hub.ext.store;
    dto["runtime"] == "gui" && dto["status"] == "exited"
        && dto["last_final_message"].is_null()
        && dto["final_message"].is_null()
        && matches!(store.last_final_message(id), Ok(None))
        && matches!(store.has_session_turn(id), Ok(false))
        && matches!(store.run_by_session(id), Ok(None))
        && matches!(store.tasks_by_session(id), Ok(tasks) if tasks.is_empty())
        && matches!(store.has_open_session_task(Some(id), dto["runtime_session_id"].as_str().unwrap_or_default()), Ok(false))
        && matches!(hub.store.last_completion_text(&super::relay::report_source_keys(hub, id)), Ok(None))
}

pub(super) fn main_owner(hub: &Hub, session: u64) -> Option<String> {
    let ctx = hub.ctx.upgrade()?;
    let (_, roster) = crate::messaging::bots::roster(hub).ok()?;
    let exact = roster.bots.iter()
        .find(|bot| bot.main_session.as_ref().is_some_and(|m| ctx.runtimes.find(&m.runtime, &m.session_id) == Some(session)))
        .map(|bot| bot.id.clone());
    if exact.is_some() {
        return exact;
    }
    // Only a cold pointer needs the alias graph: the same CLI thread came back
    // under a new session id, and the bot's runs now live there.
    let cold: Vec<(String, crate::messaging::bots::MainSession)> = roster.bots.iter()
        .filter_map(|bot| bot.main_session.as_ref().map(|m| (bot.id.clone(), m.clone())))
        .filter(|(_, m)| ctx.runtimes.find(&m.runtime, &m.session_id)
            .and_then(|id| ctx.runtimes.snapshot(id))
            .is_some_and(|dto| dto["status"] == "exited"))
        .collect();
    if cold.is_empty() {
        return None;
    }
    let graph = crate::messaging::bot_prompt::session_alias_graph(hub, &ctx.runtimes.identity_snapshots());
    cold.into_iter().find(|(_, m)| {
        let aliases = crate::messaging::bot_prompt::expand_session_key(&m.session_id, &graph);
        ctx.runtimes.resolve_live(&m.runtime, &m.session_id, &aliases) == Some(session)
    }).map(|(bot_id, _)| bot_id)
}

/// The bot's live main conversation: its public id, routing id and every
/// identity key of the same CLI thread. A restart can bring the thread back
/// under a new session id, so the stored pointer may be an exited row.
struct MainLine {
    id: u64,
    session_id: String,
    keys: HashSet<String>,
}

fn main_line(hub: &Hub, main: &crate::messaging::bots::MainSession) -> Option<MainLine> {
    let ctx = hub.ctx.upgrade()?;
    let exact = ctx.runtimes.find(&main.runtime, &main.session_id)
        .filter(|id| ctx.runtimes.snapshot(*id).is_some_and(|dto| dto["status"] != "exited"));
    let (id, aliases) = match exact {
        Some(id) => (id, vec![main.session_id.clone()]),
        None => {
            let graph = crate::messaging::bot_prompt::session_alias_graph(hub, &ctx.runtimes.identity_snapshots());
            let aliases = crate::messaging::bot_prompt::expand_session_key(&main.session_id, &graph);
            let id = ctx.runtimes.resolve_live(&main.runtime, &main.session_id, &aliases)?;
            (id, aliases)
        }
    };
    let dto = ctx.runtimes.snapshot(id)?;
    let mut keys: HashSet<String> = aliases.into_iter().collect();
    keys.insert(id.to_string());
    keys.insert(format!("kode:runtime:gui:{id}"));
    for field in ["runtime_session_id", "session_uuid", "native_thread_id"] {
        if let Some(key) = dto[field].as_str().filter(|value| !value.is_empty()) {
            keys.insert(key.to_owned());
        }
    }
    let session_id = dto["runtime_session_id"].as_str().filter(|value| !value.is_empty())
        .unwrap_or(&main.session_id).to_owned();
    Some(MainLine { id, session_id, keys })
}

/// A run in the bot's own main line is never a watch child of that line.
pub(super) fn same_main_line(hub: &Hub, main: &crate::messaging::bots::MainSession, session: u64, uuid: Option<&str>) -> bool {
    let Some(line) = main_line(hub, main) else { return false };
    if line.id == session
        || uuid.is_some_and(|uuid| line.keys.contains(uuid))
        || line.keys.contains(&session.to_string())
        || line.keys.contains(&format!("kode:runtime:gui:{session}")) {
        return true;
    }
    let Some(ctx) = hub.ctx.upgrade() else { return false };
    let Some(dto) = ctx.runtimes.snapshot(session) else { return false };
    ["runtime_session_id", "session_uuid", "native_thread_id"].iter()
        .any(|field| dto[*field].as_str().is_some_and(|key| !key.is_empty() && line.keys.contains(key)))
}

/// Session events carry who and where, so watches can filter on them.
pub(super) fn enrich(hub: &Hub, session: u64, payload: &Value, exit: bool) -> Value {
    let mut payload = payload.clone();
    payload["session_id"] = json!(session);
    if let Some(dto) = hub.ctx.upgrade().and_then(|ctx| ctx.runtimes.snapshot(session)) {
        if exit && payload["exited_at"].is_null() {
            payload["exited_at"] = dto["exited_at"].clone();
        }
        for key in ["title", "cwd", "backend_key", "runtime"] {
            if !dto[key].is_null() {
                payload[key] = dto[key].clone();
            }
        }
    }
    if let Ok(Some(owner)) = hub.ext.store.owner(session) {
        payload["labels"] = json!(owner.labels);
        payload["extension"] = json!(owner.extension);
    }
    // An exit or a question carries what the session last concluded, so the
    // bot has something to work from.
    if missing_text(&payload) {
        if let Ok(Some(last)) = hub.ext.store.last_final_message(session) {
            payload["final_message"] = last;
        }
    }
    if exit && missing_text(&payload) {
        let sources = super::relay::report_source_keys(hub, session);
        if let Ok(Some(report)) = hub.store.last_completion_text(&sources) {
            payload["final_message"] = json!({"text":report});
        }
    }
    payload
}

fn missing_text(payload: &Value) -> bool {
    payload["final_message"]["text"].as_str().is_none_or(|text| text.trim().is_empty())
}

fn run_message_key(run: &str) -> String {
    format!("run_message:{run}")
}

fn replace_awaiting_notice(hub: &Hub, run: &RunRecord, next: Option<String>) {
    let store = &hub.ext.store;
    // The dispatcher cursor survives a restart, so the associated close target must too.
    let mut notices = store.state(AWAITING_NOTICES).ok().flatten().and_then(|v| v.as_object().cloned()).unwrap_or_default();
    let previous = notices.remove(&run.id);
    if previous.as_ref().and_then(Value::as_str) == next.as_deref() { return; }
    if let Some(next) = next { notices.insert(run.id.clone(), json!(next)); }
    if let Err(error) = store.set_state(AWAITING_NOTICES, &Value::Object(notices)) {
        tracing::warn!(%error, run = run.id, "could not record awaiting notification");
    }
    if let Some(id) = previous.as_ref().and_then(Value::as_str) {
        super::attention::close_notification(hub, &run.bot, Some(id));
    }
}

fn submit_scheduled_proposal(hub: &Hub, run: &RunRecord, text: &str) -> Option<String> {
    let arguments = serde_json::from_str::<Value>(text.strip_prefix("PA_PROPOSAL\n")?).ok()?;
    let (bot, _) = crate::messaging::bots::resolve(hub, &run.bot).ok()?;
    match super::proposals::create(hub, &bot, arguments) {
        Ok(value) => value["task_id"].as_str().map(|id| format!("巡检提案 {id} 已提交。")),
        Err(error) => Some(format!("巡检提案未提交。{}", error.1)),
    }
}

fn follow_run(hub: &Hub, state: &mut Dispatcher, run: &RunRecord, event: &super::store::Event) {
    if run.finished.is_some() {
        return;
    }
    let store = &hub.ext.store;
    // Until the run's message reaches the main conversation, its turns are
    // the user's own.
    let message = store.state(&run_message_key(&run.id)).ok().flatten().and_then(|v| v.as_str().map(str::to_owned));
    if message.is_some_and(|message| !super::relay::delivered(hub, &message)) {
        return;
    }
    let watch = state.watches.iter().find(|w| w.id == run.watch_id);
    let policy = watch.map(|w| w.spec.policy.notify.clone()).unwrap_or_else(|| "attention".into());
    let report = watch.filter(|w| w.spec.policy.report_to_main).map(|w| w.spec.name.clone());
    let payload = &event.payload;
    let outcome = match event.kind.as_str() {
        "session.turn_completed" if payload["outcome"] == "idle" => {
            let text = payload["final_message"]["text"].as_str().unwrap_or_default();
            let submitted = watch
                .filter(|w| w.spec.policy.evolution && w.spec.on.topic == "schedule")
                .and_then(|_| submit_scheduled_proposal(hub, run, text));
            let text = submitted.as_deref().unwrap_or(text);
            let summary: String = text.chars().take(SUMMARY_CHARS).collect();
            let _ = store.finish_run(&run.id, RUN_COMPLETED, &summary, None);
            if let Some(name) = report.filter(|_| !summary.trim().is_empty()) {
                report_to_main(hub, run, &name, &summary);
            }
            Some((RUN_COMPLETED, text.to_owned()))
        }
        "session.turn_completed" | "session.exited" => {
            let _ = store.finish_run(&run.id, RUN_FAILED, "", Some("运行会话提前结束了"));
            Some((RUN_FAILED, String::new()))
        }
        "session.awaiting" => {
            let _ = store.set_run_status(&run.id, RUN_NEEDS_USER);
            let key = format!("watch.{}.awaiting.{}", run.id, event.seq);
            if matches!(policy.as_str(), "always" | "attention") {
                replace_awaiting_notice(hub, run, Some(super::attention::notice_id(&run.bot, &key)));
            }
            notify(hub, run, &key, RUN_NEEDS_USER, payload["summary"].as_str().unwrap_or("伙伴需要你确认一下"), &policy);
            hub.ext.watches.changed(hub);
            return;
        }
        "session.awaiting_cleared" => {
            replace_awaiting_notice(hub, run, None);
            let _ = store.set_run_status(&run.id, RUN_RUNNING);
            hub.ext.watches.changed(hub);
            return;
        }
        _ => None,
    };
    if let Some((status, summary)) = outcome {
        replace_awaiting_notice(hub, run, None);
        state.settle(&run.bot, run.workspace.as_deref());
        notify(hub, run, &format!("watch.{}.finished", run.id), status, &summary, &policy);
        hub.ext.watches.changed(hub);
        // A batch held back while this run worked may go now; in the main
        // conversation that is every watch of the bot.
        let main = in_main(hub, run);
        let watches = &state.watches;
        for (_, batch) in state.pending.iter_mut().filter(|(id, _)| **id == run.watch_id || (main && watches.iter().any(|w| w.id == **id && w.bot == run.bot))) {
            batch.due = batch.due.min(Instant::now());
        }
    }
}

/// The conclusion goes to the bot's main conversation as a queued message,
/// so the bot summarizes and reports what happened directly to the user.
fn report_to_main(hub: &Hub, run: &RunRecord, watch: &str, summary: &str) {
    // A run in the main conversation already answered there.
    if in_main(hub, run) {
        return;
    }
    let text = format!(
        "【关注 · {watch}】你在独立会话里完成了这次关注任务，原始结论如下。请提炼核心结论、关键改动/发现以及需要用户决定的事项，用简明清晰的话直接汇报给用户（无需重复派发或给子会话发回执）：\n\n{}",
        summary.chars().take(SUMMARY_CHARS).collect::<String>()
    );
    // The run itself never reports into itself.
    let except = run.session_id.map(|id| (id, run.session_uuid.clone()));
    super::attention::post_to_main(hub, &run.bot, text, format!("watch.{}.main", run.id), except);
}

fn notify(hub: &Hub, run: &RunRecord, key: &str, status: &str, text: &str, policy: &str) {
    let wanted = match policy {
        "always" => true,
        "attention" => status != RUN_COMPLETED,
        _ => false,
    };
    if !wanted {
        return;
    }
    let (subtitle, severity) = match status {
        RUN_COMPLETED => ("关注完成", "success"),
        RUN_NEEDS_USER => ("关注任务等待处理", "warning"),
        _ => ("关注任务未完成", "error"),
    };
    super::attention::notify(hub, &run.bot, key, subtitle, text, severity, run.session_id, None);
}

/// A run's message into the main conversation can stay unclaimed when that
/// conversation is stale: no turn ever follows it, `follow_run` keeps waiting,
/// and `fire` would hold this bot's every other watch behind an open run.
/// Retire those runs and let the batches already waiting go instead.
fn retire_undelivered(hub: &Arc<Hub>, state: &mut Dispatcher) {
    let Ok(runs) = hub.ext.store.open_runs() else { return };
    let now = crate::now_ms();
    let mut freed = HashSet::new();
    for run in runs {
        let message = hub.ext.store.state(&run_message_key(&run.id)).ok().flatten()
            .and_then(|value| value.as_str().map(str::to_owned));
        let Some(message) = message else { continue };
        if super::relay::delivered(hub, &message) || now.saturating_sub(run.started) < RUN_DELIVERY_PATIENCE_MS { continue }
        let error = "关注任务的消息没有被主对话接收";
        if hub.ext.store.finish_run(&run.id, RUN_FAILED, "", Some(error)).is_err() { continue }
        replace_awaiting_notice(hub, &run, None);
        freed.insert(run.bot.clone());
        state.settle(&run.bot, run.workspace.as_deref());
        notify(hub, &run, &format!("watch.{}.finished", run.id), RUN_FAILED, error, "attention");
    }
    if freed.is_empty() { return }
    for (id, batch) in state.pending.iter_mut() {
        if state.watches.iter().any(|watch| watch.id == *id && freed.contains(&watch.bot)) {
            batch.due = Instant::now();
        }
    }
    hub.ext.watches.changed(hub);
}

/// Keep only the current exit for each session within this watch batch.
fn filter_exits(events: &mut Vec<(String, Value)>, snapshot: impl Fn(u64) -> Option<Value>) {
    let mut seen = HashSet::new();
    events.retain(|(topic, payload)| {
        if topic != "session.exited" { return true; }
        let Some(id) = payload["session_id"].as_u64() else { return true };
        let current = snapshot(id);
        if current.as_ref().is_some_and(|dto| dto["status"].as_str().is_some_and(|s| s != "exited")) {
            return false;
        }
        let at = payload["exited_at"].as_u64();
        let latest = current.as_ref().and_then(|dto| dto["exited_at"].as_u64());
        if at.zip(latest).is_some_and(|(old, new)| old != new) { return false; }
        at.or(latest).is_none_or(|stamp| seen.insert((id, stamp)))
    });
}

// A queued mention owns one reply frame, even if several arrived while busy.
fn split_mentions(spec: &Spec, batch: &mut Batch) -> Option<Batch> {
    if batch.events.len() < 2 || spec.on.topic != "wecom/mention" || !spec.on.conditions.contains_key("bot_id") {
        return None;
    }
    Some(Batch { events: batch.events.split_off(1), dropped: 0, due: batch.due })
}

/// Start runs for batches whose window closed, within each watch's budget.
async fn fire(hub: &Arc<Hub>, state: &mut Dispatcher) {
    retire_undelivered(hub, state);
    let now = Instant::now();
    let due: Vec<String> = state.pending.iter().filter(|(_, b)| b.due <= now).map(|(id, _)| id.clone()).collect();
    for id in due {
        let Some(watch) = state.watches.iter().find(|w| w.id == id) else {
            state.pending.remove(&id);
            continue;
        };
        let store = &hub.ext.store;
        // The main conversation follows one run at a time, whichever watch it is for.
        let running = store.open_runs().map(|runs| runs.iter().any(|r| r.watch_id == id || (r.bot == watch.bot && in_main(hub, r)))).unwrap_or(false);
        let spent = store.runs_since(&id, crate::now_ms().saturating_sub(HOUR_MS)).unwrap_or(0);
        if running || spent >= watch.spec.policy.max_runs_per_hour {
            // One run per watch at a time; the budget refills over the hour.
            if let Some(batch) = state.pending.get_mut(&id) {
                batch.due = now + if running { RETRY } else { Duration::from_secs(60) };
            }
            continue;
        }
        let mut batch = state.pending.remove(&id).unwrap();
        let ctx = hub.ctx.upgrade();
        filter_exits(&mut batch.events, |id| ctx.as_ref()?.runtimes.snapshot(id));
        if batch.events.is_empty() { continue; }
        let (bot, spec) = (watch.bot.clone(), watch.spec.clone());
        if let Err(reason) = evolution_admission(hub, &bot, &spec) {
            tracing::debug!(watch = %id, %reason, "skipped evolution watch before session dispatch");
            continue;
        }
        if let Some(rest) = split_mentions(&spec, &mut batch) {
            state.pending.insert(id.clone(), rest);
        }
        match start(hub, &id, &bot, &spec, batch.events, batch.dropped).await {
            Ok(workspace) => state.busy.entry(bot).or_default().push((workspace, None)),
            Err(e) => tracing::warn!(error=%e, watch=%id, "bot watch run did not start"),
        }
        hub.ext.watches.changed(hub);
    }
}

fn evolution_admission(hub: &Hub, bot_id: &str, spec: &Spec) -> anyhow::Result<()> {
    if spec.policy.evolution && spec.on.topic == "schedule" {
        let (bot, _) = crate::messaging::bots::resolve(hub, bot_id)?;
        super::proposals::check_budget(hub, &bot).map_err(|err| anyhow::anyhow!(err.1))?;
    }
    Ok(())
}

#[cfg(test)]
pub(super) async fn test_evolution_filter(hub: &Arc<Hub>, bot: &crate::messaging::bots::Bot) {
    let spec = serde_json::from_value(json!({
        "name":"Inspection", "on":{"topic":"schedule","match":{"cron":"0 9 * * *"}},
        "do":"Inspect repository", "policy":{"evolution":true}
    })).unwrap();
    let mut state = Dispatcher::default();
    state.watches.push(Watch { id: "proposal-test".into(), bot: bot.id.clone(), spec });
    state.pending.insert("proposal-test".into(), Batch {
        due: Instant::now(), events: vec![("schedule".into(), json!({}))], dropped: 0,
    });
    fire(hub, &mut state).await;
    assert!(hub.ext.store.open_runs().unwrap().is_empty());
}

fn run_text(spec: &Spec, events: &[(String, Value)], dropped: usize, last: Option<String>) -> String {
    if let [(topic, payload)] = events {
        if topic == "wecom/mention" && payload["bot_id"].is_string() && spec.on.conditions.get("bot_id") == Some(&payload["bot_id"]) {
            let route = json!({"bot_id":payload["bot_id"],"chat_id":payload["chat_id"],"msg_id":payload["msg_id"]});
            return format!("[WeCom reply] {route}\n【关注 · {}】\n- {}\n\n{}\n仅回答当前企微消息，不要夹带主会话的其他任务、进度或通知。", spec.name, watch_spec::describe(topic, payload), spec.instructions.trim());
        }
    }
    let kind = if events.iter().all(|(topic, _)| topic == "schedule") { "定时" } else { "由事件触发的" };
    let mut text = format!("【关注 · {}】这是一次{kind}自动运行，没有人在实时看着。\n\n发生了什么：\n", spec.name);
    for (topic, payload) in events {
        text.push_str(&format!("- {}\n", watch_spec::describe(topic, payload)));
    }
    if dropped > 0 {
        text.push_str(&format!("- ……另有 {dropped} 个更早的同类事件\n"));
    }
    if let Some(last) = last.filter(|_| spec.policy.carry_last_summary) {
        text.push_str(&format!("\n上一次运行的结论：\n{}\n", last.chars().take(1500).collect::<String>()));
    }
    text.push_str(&format!("\n你要做的：\n{}\n\n完成后用几句话写清结论；需要人来决定的事单独列出来。", spec.instructions.trim()));
    if spec.policy.evolution && spec.on.topic == "schedule" {
        text.push_str("\n发现有证据支持的改进时，先用 bot_proposal_create 提交结构化提案，填写 evidence、dedup_key、risk、cost 和 plan。可执行 DoD 或路由变更填写 config。结论中附返回的提案 ID。若工具不可用，回复首行 PA_PROPOSAL，下一行开始提供同样的 JSON 参数。");
    }
    if let Some(chat) = &spec.policy.post_to_wecom {
        text.push_str(&format!("\n最后用 wecom_message_send 把这份汇报发到企业微信会话 chat_id={chat}（先结论后细节，适合在手机上读）。"));
    }
    text
}

/// Where the run works: the policy's choice, else where the event happened
/// (when that folder exists here), else a legacy `default_cwd`, else the
/// bot's own folder (`Bot::task_workspace`).
fn workspace_for(spec: &Spec, events: &[(String, Value)], bot: &crate::messaging::bots::Bot, root: &Path) -> anyhow::Result<PathBuf> {
    if let Some(path) = &spec.policy.workspace {
        return Ok(path.into());
    }
    let near = events.last().and_then(|(_, p)| p["workspace"].as_str().or(p["cwd"].as_str())).map(PathBuf::from).filter(|p| p.is_dir());
    match near {
        Some(path) => Ok(path),
        None => bot.ensure_task_workspace(root),
    }
}

async fn start(hub: &Arc<Hub>, watch: &str, bot_id: &str, spec: &Spec, events: Vec<(String, Value)>, dropped: usize) -> anyhow::Result<PathBuf> {
    let store = &hub.ext.store;
    let run_id = format!("run-{}", uuid::Uuid::new_v4().simple());
    let mut run = RunRecord {
        id: run_id.clone(),
        watch_id: watch.into(),
        bot: bot_id.into(),
        status: RUN_STARTING.into(),
        trigger: json!({"events":events.iter().map(|(t, p)| json!({"topic":t,"summary":watch_spec::describe(t, p)})).collect::<Vec<_>>(),"dropped":dropped}),
        session_id: None,
        session_uuid: None,
        workspace: None,
        summary: String::new(),
        error: None,
        seen: false,
        started: crate::now_ms(),
        finished: None,
    };
    let prepared = (|| {
        let (bot, root) = crate::messaging::bots::resolve(hub, bot_id)?;
        let workspace = workspace_for(spec, &events, &bot, &root)?;
        Ok::<_, anyhow::Error>((bot, workspace))
    })();
    let (bot, workspace) = match prepared {
        Ok(prepared) => prepared,
        Err(e) => {
            store.insert_run(&run)?;
            store.finish_run(&run_id, RUN_FAILED, "", Some(&e.to_string()))?;
            return Err(e);
        }
    };
    run.workspace = Some(workspace.to_string_lossy().into_owned());
    store.insert_run(&run)?;
    // A bot with a main conversation takes the run there as a session message
    // from the watch, which waits for the conversation to be free. A cold
    // pointer is resolved through its aliases so the same CLI thread's live
    // successor is still treated as the main conversation.
    // A queued message would inherit the main CLI's already loaded plugins.
    let isolated = crate::messaging::extensions::scope::watch_needs_overlay(hub, &bot.id)?;
    let live_main = if isolated { None } else { bot.main_session.as_ref().and_then(|main| main_line(hub, main)) };
    if let Some(line) = live_main {
        if let Some(message) = super::relay::post_run(hub, &bot, watch, &spec.name, &run_text(spec, &events, dropped, None), &run_id) {
            store.set_state(&run_message_key(&run_id), &json!(message.id))?;
            store.run_started(&run_id, line.id, Some(&line.session_id))?;
            return Ok(workspace);
        }
    }
    // Without messaging the text is typed into the live main conversation,
    // dsh brings an unloaded one back, and only a bot without one gets a
    // session of the watch's own.
    let reuse = if isolated { None } else {
        main_session(hub, &bot).or_else(|| if bot.main_session.is_some() { None } else { reusable(hub, watch, &workspace) })
    };
    // A continued session already remembers the last conclusion.
    let last = if reuse.is_some() { None } else { store.last_summary(watch)? };
    let text = run_text(spec, &events, dropped, last);
    let launched = match reuse {
        Some(session) => resume(hub, session, text, &run_id).await,
        None => {
            // Never above the bot's ceiling: a lower ceiling wins.
            let permission = crate::messaging::bots::effective_permission(Some(&spec.policy.permission), &bot.permission_ceiling).unwrap_or_else(|_| bot.permission_ceiling.clone());
            let title = format!("{} · {}", bot.name, spec.name);
            launch(hub, &bot, &workspace, &permission, &title, text, &run_id, false).await
        }
    };
    match launched {
        Ok((session, uuid)) => {
            if let Some(main) = bot.main_session.as_ref().filter(|main| uuid.as_deref() != Some(main.session_id.as_str())) {
                // The live successor of a cold pointer is the bot's own main
                // conversation, not a child of it. Never record that edge:
                // it locks the #182 heal loop and shows a phantom parent in dsh.
                if !same_main_line(hub, main, session, uuid.as_deref()) {
                    let child = uuid.clone().unwrap_or_else(|| format!("kode:runtime:gui:{session}"));
                    crate::messaging::session_tree::register_child_session(
                        hub,
                        crate::messaging::session_tree::Link { child: &child, child_id: Some(session), child_node_id: None, parent: &main.session_id, parent_id: None, kind: "watch", title: &spec.name, agent: None, model: None },
                        Some(&bot.id),
                    )?;
                }
            }
            store.run_started(&run_id, session, uuid.as_deref())?;
            Ok(workspace)
        }
        Err(e) => {
            store.finish_run(&run_id, RUN_FAILED, "", Some(&e.to_string()))?;
            Err(e)
        }
    }
}

pub(super) fn in_main(hub: &Hub, run: &RunRecord) -> bool {
    run.session_id.and_then(|session| main_owner(hub, session)).as_deref() == Some(run.bot.as_str())
}

/// The bot's main conversation while it is open and its runtime is up; the
/// same lookup as [`main_owner`], so the run is known to be in main.
fn main_session(hub: &Hub, bot: &crate::messaging::bots::Bot) -> Option<(u64, Option<String>)> {
    let line = main_line(hub, bot.main_session.as_ref()?)?;
    let ctx = hub.ctx.upgrade()?;
    let dto = ctx.runtimes.snapshot(line.id)?;
    if !dto["runtime"].as_str().is_some_and(|runtime| ctx.runtimes.available(runtime)) {
        return None;
    }
    Some((line.id, Some(line.session_id)))
}

/// Without a main conversation, one watch keeps one conversation: its earlier session, while it is still
/// open in the same folder and its runtime is up, takes the next run instead
/// of a new session.
fn reusable(hub: &Hub, watch: &str, workspace: &Path) -> Option<(u64, Option<String>)> {
    let last = hub.ext.store.last_session_run(watch).ok()??;
    let id = last.session_id?;
    if last.workspace.as_deref() != Some(&*workspace.to_string_lossy()) {
        return None;
    }
    let ctx = hub.ctx.upgrade()?;
    let dto = ctx.runtimes.snapshot(id).filter(|dto| dto["status"] != "exited")?;
    let archived = hub.reconcile_archive_visibility().ok()?;
    if ["runtime_session_id", "session_uuid"].iter()
        .any(|key| dto[*key].as_str().is_some_and(|key| archived.ids.contains(key)))
    {
        return None;
    }
    if !dto["runtime"].as_str().is_some_and(|runtime| ctx.runtimes.available(runtime)) {
        return None;
    }
    Some((id, last.session_uuid))
}

async fn resume(hub: &Arc<Hub>, (id, uuid): (u64, Option<String>), text: String, run: &str) -> anyhow::Result<(u64, Option<String>)> {
    let ctx = hub.ctx.upgrade().ok_or_else(|| anyhow::anyhow!("Kode is stopping"))?;
    ctx.runtimes.command(id, "input", json!({"text":text}), &format!("watch.{run}.in")).await?;
    Ok((id, uuid))
}

/// A fresh session for the run: dsh when it is running (where bots live),
/// else the GUI runtime.
pub(super) async fn launch(hub: &Arc<Hub>, bot: &crate::messaging::bots::Bot, workspace: &Path, permission: &str, title: &str, text: String, run: &str, force_isolated: bool) -> anyhow::Result<(u64, Option<String>)> {
    let ctx = hub.ctx.upgrade().ok_or_else(|| anyhow::anyhow!("Kode is stopping"))?;
    let rid = format!("watch.{run}");
    let cwd = workspace.to_string_lossy();
    if ctx.runtimes.available("dsh") {
        let isolated = force_isolated || crate::messaging::extensions::scope::watch_needs_overlay(hub, &bot.id)?;
        let payload = json!({"bot_id":bot.id,"task":text,"workspace":cwd,"permission":permission,"title":title,"isolated_watch":isolated});
        let value = request_patiently(&ctx, "dsh", "bot_run", payload, &rid).await?;
        let id = value["id"].as_u64().ok_or_else(|| anyhow::anyhow!("dsh did not return the run session"))?;
        return Ok((id, value["runtime_session_id"].as_str().map(str::to_owned)));
    }
    if !ctx.runtimes.available("gui") {
        anyhow::bail!("Kode 和 dsh 都没有在运行，伙伴没法开始");
    }
    std::fs::create_dir_all(workspace)?;
    let root = crate::messaging::bots::roster(hub)
        .map(|(_, r)| r.root())
        .unwrap_or_else(|_| crate::messaging::bots::default_root());
    crate::messaging::bot_prompt::repair_bot_skill_links(&bot.home(&root), &bot.skills);
    crate::messaging::bot_prompt::refresh_bot_rule_files(hub, bot, &root);
    let persona = crate::messaging::bot_prompt::effective_prompt(hub, bot);
    let allowed = crate::messaging::extensions::child_plugin_ids(hub, &bot.id)?;
    let payload = json!({
        "backend_key":bot.backend_key,"cwd":cwd,"model":bot.model,"reasoning_effort":bot.reasoning_effort,"permission_mode":permission,
        "system_prompt":persona,"title":title,
        "bot_runtime":{"botId":bot.id,"child":true,"allowedPluginIds":allowed}
    });
    let dto = request_patiently(&ctx, "gui", "create_session", payload, &rid).await?;
    let id = dto["id"].as_u64().ok_or_else(|| anyhow::anyhow!("runtime did not return a session"))?;
    let uuid = dto["session_uuid"].as_str().or_else(|| dto["runtime_session_id"].as_str()).map(str::to_owned);
    let text = if dto["system_prompt"] == "applied" { text } else { format!("{persona}\n\n{text}") };
    tokio::spawn(deliver_initial(hub.clone(), ctx.clone(), id, text, format!("{rid}.in")));
    Ok((id, uuid))
}

/// Starting an Agent can outlast one runtime request (30 s). The same request
/// id is idempotent, so asking again picks up the outcome instead of
/// starting a second session.
async fn request_patiently(ctx: &crate::Ctx, runtime: &str, kind: &str, payload: Value, rid: &str) -> anyhow::Result<Value> {
    let mut attempt = 0;
    loop {
        match ctx.runtimes.request(runtime, None, kind, payload.clone(), rid).await {
            Err(e) if attempt < START_PATIENCE && e.to_string().contains("outcome unconfirmed") => attempt += 1,
            other => return other,
        }
    }
}

// ---- API ------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Publish {
    name: String,
    #[serde(default)]
    payload: Value,
}
/// `POST /api/ext/v1/events/publish`: an extension's own event, as topic
/// `<extension>/<name>`, for bots to watch.
pub(super) async fn publish(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(req): Json<Publish>) -> Result<Json<Value>> {
    let caller = caller(&hub, &h)?;
    caller.require("events.publish")?;
    let name_ok = !req.name.is_empty() && req.name.len() <= 64 && req.name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"-_.".contains(&b));
    if !name_ok {
        return Err(Error(StatusCode::BAD_REQUEST, "event name: 1–64 of a-z 0-9 - _ .".into()));
    }
    let payload = if req.payload.is_null() { json!({}) } else { req.payload };
    if !payload.is_object() || payload.to_string().len() > MAX_PUBLISH_BYTES {
        return Err(Error(StatusCode::BAD_REQUEST, format!("payload must be an object under {MAX_PUBLISH_BYTES} bytes")));
    }
    let topic = format!("{}/{}", caller.extension, req.name);
    let event = hub.ext.append(0, &topic, payload)?;
    Ok(Json(json!({"topic":topic,"seq":event.seq,"ts":event.ts})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct WorkbenchPublish {
    topic: String,
    #[serde(default)]
    payload: Value,
}
/// `POST /api/v1/messaging/workbench/events`: host-owner bridge event ingress (e.g. `wecom/message`).
pub(super) async fn workbench_publish(
    State(hub): State<Arc<Hub>>,
    h: HeaderMap,
    Json(req): Json<WorkbenchPublish>,
) -> Result<Json<Value>> {
    super::admin(&hub, &h)?;
    let valid = req.topic.split_once('/').is_some_and(|(ns, name)| {
        crate::messaging::model::valid_id(ns)
            && !name.is_empty()
            && name.len() <= 64
            && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"-_.".contains(&b))
    });
    if !valid {
        return Err(Error(StatusCode::BAD_REQUEST, "topic must be <namespace>/<name>".into()));
    }
    let payload = if req.payload.is_null() { json!({}) } else { req.payload };
    if !payload.is_object() || payload.to_string().len() > MAX_PUBLISH_BYTES {
        return Err(Error(StatusCode::BAD_REQUEST, format!("payload must be an object under {MAX_PUBLISH_BYTES} bytes")));
    }
    let event = hub.ext.append(0, &req.topic, payload)?;
    Ok(Json(json!({"topic": req.topic,"seq":event.seq,"ts":event.ts})))
}

#[derive(Deserialize)]
pub(super) struct ListQuery {
    bot: Option<String>,
    /// Long poll: answer once the revision passes this (or after 25 s).
    after: Option<u64>,
}
pub(super) async fn list(State(hub): State<Arc<Hub>>, h: HeaderMap, Query(q): Query<ListQuery>) -> Result<Json<Value>> {
    crate::messaging::api::admin(&hub, &h).map_err(|error| Error(error.0, error.1))?;
    if let Some(bot) = q.bot.as_deref() {
        crate::messaging::bots::require_explicit_id(bot)?;
    }
    if let Some(after) = q.after {
        let mut rx = hub.ext.watches.revision.subscribe();
        let _ = tokio::time::timeout(Duration::from_secs(25), rx.wait_for(|r| *r > after)).await;
    }
    Ok(Json(view(&hub, q.bot.as_deref())?))
}

pub(crate) fn view(hub: &Hub, bot: Option<&str>) -> anyhow::Result<Value> {
    let store = &hub.ext.store;
    let watches: Vec<Value> = store
        .watches()?
        .into_iter()
        .filter(|w| bot.map_or(true, |b| w.bot == b))
        .map(|w| json!({"id":w.id,"bot":w.bot,"enabled":w.enabled,"spec":w.spec,"updated":w.updated}))
        .collect();
    let unseen: serde_json::Map<String, Value> = store.unseen()?.into_iter().map(|(bot, n)| (bot, json!(n))).collect();
    Ok(json!({
        "revision": *hub.ext.watches.revision.borrow(),
        "watches": watches,
        "runs": store.runs(bot, 50)?,
        "tasks": super::tasks::view(hub, bot)?,
        "unseen": unseen,
        "topics": watch_spec::BUILTIN_TOPICS,
        "protocol": kode_protocol::PROTOCOL_NAME,
        "event_cursor": store.latest_seq(),
    }))
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(in crate::messaging) enum Change {
    Upsert {
        #[serde(default)]
        id: Option<String>,
        bot: String,
        spec: Value,
        #[serde(default = "enabled")]
        enabled: bool,
    },
    Toggle { id: String, enabled: bool },
    Delete { id: String },
    /// Run once now, as if the event had just happened.
    Run { id: String },
    Seen { bot: String },
}
fn enabled() -> bool {
    true
}

pub(super) async fn change(State(hub): State<Arc<Hub>>, h: HeaderMap, Json(change): Json<Change>) -> Result<Json<Value>> {
    crate::messaging::api::admin(&hub, &h).map_err(|error| Error(error.0, error.1))?;
    Ok(Json(apply_change(&hub, change)?))
}

pub(in crate::messaging) fn apply_change(hub: &Hub, change: Change) -> Result<Value> {
    let store = &hub.ext.store;
    let mut saved = None;
    let find = |id: &str| -> Result<WatchRecord> {
        store.watches()?.into_iter().find(|w| w.id == id).ok_or_else(|| Error(StatusCode::NOT_FOUND, "这个关注已不存在".into()))
    };
    match change {
        Change::Upsert { id, bot, spec, enabled } => {
            crate::messaging::bots::require_explicit_id(&bot)?;
            let mut parsed: Spec = serde_json::from_value(spec).map_err(|e| Error(StatusCode::BAD_REQUEST, format!("关注设置无效：{e}")))?;
            parsed.validate()?;
            // File events name the real path (macOS: /private/var, not /var).
            if let Some(Value::String(path)) = parsed.on.conditions.get_mut("workspace") {
                if let Ok(real) = std::fs::canonicalize(Path::new(path.as_str())) {
                    *path = kode_core::pty::simplify_windows_path(&real).to_string_lossy().into_owned();
                }
            }
            crate::messaging::bots::resolve(hub, &bot).map_err(|e| Error(StatusCode::NOT_FOUND, e.to_string()))?;
            let id = match id {
                Some(id) => {
                    if find(&id)?.bot != bot {
                        return Err(Error(StatusCode::BAD_REQUEST, "关注不能换给别的伙伴".into()));
                    }
                    id
                }
                None => format!("watch-{}", uuid::Uuid::new_v4().simple()),
            };
            store.set_state(&format!("schedule:{id}"), &json!(Local::now().timestamp_millis()))?;
            store.save_watch(&WatchRecord { id: id.clone(), bot, spec: serde_json::to_value(&parsed).map_err(anyhow::Error::from)?, enabled, updated: 0 })?;
            saved = Some(id);
        }
        Change::Toggle { id, enabled } => {
            let mut watch = find(&id)?;
            watch.enabled = enabled;
            // Paused time is not caught up after re-enabling.
            store.set_state(&format!("schedule:{id}"), &json!(Local::now().timestamp_millis()))?;
            store.save_watch(&watch)?;
        }
        Change::Delete { id } => {
            store.delete_watch(&id)?;
        }
        Change::Run { id } => {
            find(&id)?;
            ctx(hub)?;
            // The dispatcher starts it, so its session is followed like any run.
            hub.ext.watches.manual.lock().push(id);
            hub.ext.watches.wake.notify_one();
            return Ok(view(hub, None)?);
        }
        Change::Seen { bot } => {
            crate::messaging::bots::require_explicit_id(&bot)?;
            if store.mark_runs_seen(&bot)? {
                hub.ext.watches.changed(hub);
            }
            return Ok(view(hub, None)?);
        }
    }
    hub.ext.watches.reload(hub);
    let mut view = view(hub, None)?;
    if let Some(id) = saved {
        view["saved"] = json!(id);
    }
    Ok(view)
}

#[cfg(test)]
mod clock_tests {
    #[test]
    fn coalesced_exits_keep_real_first_turn_failures_once() {
        let mut events = [1, 2, 2, 3].map(|id| ("session.exited".into(), json!({"session_id":id,"exited_at":5,"turns":0}))).to_vec();
        filter_exits(&mut events, |id| Some(match id {
            1 => json!({"status":"busy"}),
            3 => json!({"status":"exited","exited_at":6}),
            _ => json!({"status":"exited","exited_at":5}),
        }));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].1["session_id"], 2);
    }

    use super::*;

    fn dispatcher(cron: &str) -> Dispatcher {
        let spec: Spec = serde_json::from_value(json!({"name":"站会","on":{"topic":"schedule","match":{"cron":cron}},"do":"写站会"})).unwrap();
        Dispatcher { watches: vec![Watch { id: "w1".into(), bot: "b1".into(), spec }], ..Default::default() }
    }
    fn gateway() -> Gateway {
        Gateway::with_store(super::super::store::Store::memory(), Duration::from_secs(1))
    }
    fn at(h: u32, m: u32) -> DateTime<Local> {
        Local.with_ymd_and_hms(2026, 11, 27, h, m, 0).earliest().unwrap()
    }

    #[test]
    fn a_new_time_trigger_waits_for_its_next_slot() {
        let (gateway, mut state) = (gateway(), dispatcher("0 9 * * *"));
        state.reload_clocks(&gateway, at(8, 0));
        assert!(state.pending.is_empty());
        assert_eq!(state.clocks["w1"].1, at(9, 0));
        state.tick_clocks(&gateway, at(8, 59));
        assert!(state.pending.is_empty());
        state.tick_clocks(&gateway, at(9, 0));
        let batch = &state.pending["w1"];
        assert_eq!(batch.events[0].0, "schedule");
        assert_eq!(batch.events[0].1["cron"], "0 9 * * *");
        assert!(state.clocks["w1"].1 > at(9, 0), "the next slot is tomorrow");
        assert_eq!(gateway.store.state("schedule:w1").unwrap(), Some(json!(at(9, 0).timestamp_millis())));
    }

    #[test]
    fn a_recent_missed_slot_runs_once_and_an_old_one_is_skipped() {
        let (gateway, mut state) = (gateway(), dispatcher("0 9 * * *"));
        gateway.store.set_state("schedule:w1", &json!(at(8, 0).timestamp_millis())).unwrap();
        state.reload_clocks(&gateway, at(10, 0));
        assert_eq!(state.pending["w1"].events[0].1["missed"], true);
        // Reloading again (another watch changed) does not queue it twice.
        state.pending.clear();
        state.reload_clocks(&gateway, at(10, 5));
        assert!(state.pending.is_empty());

        let (gateway, mut state) = (super::clock_tests::gateway(), dispatcher("0 9 * * *"));
        gateway.store.set_state("schedule:w1", &json!((at(9, 0) - chrono::Duration::days(2)).timestamp_millis())).unwrap();
        state.reload_clocks(&gateway, at(8, 0));
        assert!(state.pending.is_empty(), "yesterday's run is more than 12 hours old");
    }

    #[test]
    fn queued_mentions_keep_individual_routes_and_no_previous_summary() {
        let spec: Spec = serde_json::from_value(json!({"name":"Inbox","on":{"topic":"wecom/mention","match":{"bot_id":"b"}},"do":"Reply"})).unwrap();
        let events = ["first", "second"].into_iter().map(|id| ("wecom/mention".into(), json!({"bot_id":"b","chat_id":"c","msg_id":id,"content":id}))).collect();
        let mut batch = Batch { events, dropped: 0, due: Instant::now() };
        let rest = split_mentions(&spec, &mut batch).unwrap();
        let text = run_text(&spec, &batch.events, 0, Some("private".into()));
        assert!(text.starts_with("[WeCom reply] ") && text.contains("first"));
        assert!(!text.contains("second") && !text.contains("private"));
        assert_eq!(rest.events[0].1["msg_id"], "second");
    }

    #[test]
    fn scheduled_runs_say_they_are_scheduled_and_where_to_post() {
        let mut spec: Spec = serde_json::from_value(json!({"name":"周报","on":{"topic":"schedule","match":{"cron":"0 17 * * 5"}},"do":"写周报"})).unwrap();
        spec.policy.post_to_wecom = Some("group_1".into());
        spec.policy.evolution = true;
        let text = run_text(&spec, &[("schedule".into(), json!({"cron":"0 17 * * 5"}))], 0, None);
        assert!(text.contains("定时自动运行") && text.contains("每周五 17:00") && text.contains("chat_id=group_1") && text.contains("bot_proposal_create"), "{text}");
    }
}
