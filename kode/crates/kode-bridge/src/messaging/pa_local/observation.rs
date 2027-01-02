#[path = "wake_review.rs"]
mod wake_review;
use super::*;

pub(super) fn effective_tokens(tokens: &crate::TokensDto) -> u64 {
    tokens.input.saturating_sub(tokens.cached).saturating_add(tokens.output)
}

pub(super) fn book_usage(hub: &Hub, session: &str, generations: &[String]) -> bool {
    let key = format!("pa-usage-booked:{session}");
    let mut ids: Vec<String> = serde_json::from_value(hub.ext.store.state(&key).ok().flatten().unwrap_or_default()).unwrap_or_default();
    let mut seen: std::collections::HashSet<_> = ids.iter().cloned().collect();
    let before = ids.len();
    ids.extend(generations.iter().filter(|id| seen.insert((*id).clone())).cloned());
    if before == ids.len() { return false; }
    ids.drain(..ids.len().saturating_sub(4096));
    hub.ext.store.set_state(&key, &json!(ids)).is_ok()
}

/// DSH/ACP turns have no native PTY token tally and may finish without a bus
/// `message.usage` event. Reconcile their usage from the same `.jsonl` sources
/// `usage_ledger` ingests, keeping booked `generation_id`s so one turn is
/// billed into `eval_ledger` exactly once.
pub(super) fn usage_ledger_tokens(hub: &Hub, session: &str, runtime: &str, since_ms: u64) -> Option<crate::TokensDto> {
    let key = format!("pa-usage-booked:{session}");
    let booked: std::collections::HashSet<String> = serde_json::from_value(
        hub.ext.store.state(&key).ok().flatten().unwrap_or(json!([])),
    ).unwrap_or_default();
    let mut turn = crate::usage_ledger::session_turn_usage(session, since_ms as i64, &booked);
    if turn.generations.is_empty() && runtime != session {
        turn = crate::usage_ledger::session_turn_usage(runtime, since_ms as i64, &booked);
    }
    if turn.generations.is_empty() {
        return None;
    }
    book_usage(hub, session, &turn.generations);
    Some(crate::TokensDto {
        total: turn.usage.total,
        input: turn.usage.input,
        output: turn.usage.output,
        cached: turn.usage.cached,
    })
}

/// Accumulated token usage of one published DSH turn. The CLI's usage arrives
/// with assistant messages; `session.status idle` closes the turn.
#[derive(Default)]
pub(super) struct DshUsage {
    input: u64,
    output: u64,
    cached: u64,
}
impl DshUsage {
    pub(super) fn add(&mut self, payload: &Value) {
        let number = |key: &str| payload[key].as_u64().unwrap_or_default();
        self.input = self.input.saturating_add(number("input_tokens"));
        self.output = self.output.saturating_add(number("output_tokens"));
        self.cached = self.cached.saturating_add(number("cached_tokens"));
    }
    pub(super) fn tokens(&self) -> Option<crate::TokensDto> {
        (self.input > 0 || self.output > 0).then(|| crate::TokensDto {
            total: self.input.saturating_add(self.output),
            input: self.input,
            output: self.output,
            cached: self.cached,
        })
    }
}

pub(super) fn dsh_turn_finished(event: &crate::EventEnvelope) -> bool {
    matches!(event.r#type.as_str(), "session.turn_finished" | "session.exited")
        || event.r#type == "session.status" && event.payload["status"] == "idle"
}

/// Published `dsh:*` partner sessions are not in the native PTY map. Their
/// identity, workspace and turn usage come from the runtime snapshot instead.
pub(super) fn published_identity(ctx: &Ctx, id: u64) -> Option<(String, String)> {
    let dto = ctx.runtimes.snapshot(id)?;
    if dto["runtime"] != "dsh"
        && !dto["runtime_backend_key"].as_str().is_some_and(|key| key.starts_with("dsh:"))
    {
        return None;
    }
    let session = dto["session_uuid"]
        .as_str()
        .or_else(|| dto["runtime_session_id"].as_str())
        .or_else(|| dto["session_id"].as_str())?
        .to_owned();
    let workspace = dto["cwd"].as_str()?.to_owned();
    Some((session, workspace))
}

pub(super) fn published_bot_id(hub: &Hub, ctx: &Ctx, id: u64) -> String {
    let runtime = id.to_string();
    ctx.runtimes
        .snapshot(id)
        .and_then(|dto| dto["bot_id"].as_str().map(str::to_owned))
        .or_else(|| {
            super::super::bots::roster(hub)
                .ok()
                .and_then(|(_, roster)| {
                    roster.adopted.get(&runtime).cloned().or_else(|| {
                        roster.bots.iter().find(|bot| {
                            bot.main_session.as_ref().is_some_and(|main| {
                                ctx.runtimes.find(&main.runtime, &main.session_id) == Some(id)
                            })
                        }).map(|bot| bot.id.clone())
                    })
                })
        })
        .unwrap_or_default()
}

pub(in crate::messaging) fn observe(hub: &Arc<Hub>, ctx: &Arc<Ctx>) {

    use std::collections::HashMap;

    super::super::pa_reflection::start(ctx, hub);
    super::super::ext::pa_proxy::schedule_sweep(hub);
    let (mut events, baseline) = ctx.bus.subscribe_with_cursor();
    let mut stop = hub.ext.stop_signal();
    let hub = Arc::downgrade(hub);
    let ctx = Arc::downgrade(ctx);
    tokio::spawn(async move {
        let mut wake_reviews = wake_review::Turns::default();
        let mut chat = super::super::ext::pa_proxy::ChatTurns::default();
        let mut user_turns = HashMap::<crate::SessionId, bool>::new();
        let mut dsh_usage = HashMap::<crate::SessionId, DshUsage>::new();
        let mut cursor = baseline;
        let mut replay_floor = baseline;
        let mut catch_up = std::collections::VecDeque::new();
        loop {
            let event = if let Some(event) = catch_up.pop_front() {
                event
            } else {
                let delivery = tokio::select! {
                    _ = stop.changed() => break,
                    delivery = events.recv() => delivery,
                };
                match delivery {
                    Ok(event) if event.seq.is_some_and(|seq| seq <= replay_floor) => continue,
                    Ok(event) => event,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                        let (Some(hub), Some(ctx)) = (hub.upgrade(), ctx.upgrade()) else {
                            break;
                        };
                        catch_up.extend(ctx.bus.retained_after(cursor));
                        replay_floor = catch_up.back().and_then(|event| event.seq).unwrap_or(cursor);
                        tracing::warn!(skipped, cursor, replay_floor, "PA observation stream missed events; replaying retained events");
                        super::super::ext::pa_proxy::schedule_sweep(&hub);
                        continue;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            };
            if let Some(seq) = event.seq {
                cursor = cursor.max(seq);
            }
            let (Some(hub), Some(ctx)) = (hub.upgrade(), ctx.upgrade()) else {
                break;
            };
            if is_incognito(&event.session_id.to_string()) {
                let uuid = event.payload["session_uuid"].as_str().map(str::to_owned)
                    .or_else(|| ctx.sessions.lock().get(&event.session_id)?.session_id.clone());
                if let Some(uuid) = uuid {
                    register_incognito(event.session_id, Some(&uuid));
                }
                continue;
            }
            if matches!(event.r#type.as_str(), "compact_boundary" | "thread/compacted" | "compaction/end")
                || event.payload["type"] == "compact_boundary" {
                let _ = compact(&ctx, &hub, &event).await;
                continue;
            }
            if matches!(event.r#type.as_str(), "session.created" | "session.exited") {
                crate::cloud_sync::CloudSyncManager::notify_pa_changed(&ctx);
            }
            if event.r#type == "session.exited" {
                if let Err(error) = complete_contact(&hub, &ctx, &event) {
                    tracing::warn!(%error, "could not complete PA contact");
                }
            }
            if event.r#type == "meta" && event.payload.get("user_interaction").is_none() {
                continue;
            }
            if !matches!(
                event.r#type.as_str(),
                "message"
                    | "session.turn_finished"
                    | "session.created"
                    | "session.updated"
                    | "session.status"
                    | "session.exited"
                    | "interaction.resolved"
                    | "session.turn_completed"
                    | "meta"
            ) {
                continue;
            }
            // Published GUI/DSH sessions are not present in the native PTY map.
            // Only look up the runtime snapshot for those, so native PTY
            // message traffic never pays for an extra SQLite read per event.
            let native = ctx.sessions
                    .lock()
                    .get(&event.session_id)
                    .and_then(|session| {
                        Some((
                            session.session_id.clone()?,
                            session.cwd.to_str()?.to_owned(),
                            if matches!(event.r#type.as_str(), "session.turn_finished" | "session.exited") {
                                Some(crate::session_to_dto(session).tokens)
                            } else {
                                None
                            },
                        ))
                    });
            let published_session = native.is_none()
                .then(|| published_identity(&ctx, event.session_id))
                .flatten();
            let published = published_session.is_some();
            let turn_finished = dsh_turn_finished(&event);
            wake_reviews.observe(&hub, &ctx, &event, turn_finished);
            if matches!(event.r#type.as_str(), "message" | "session.turn_finished" | "session.exited") {
                chat.observe(&hub, event.session_id, &event.r#type, &event.payload, event.ts);
            } else if published && turn_finished {
                // A DSH runtime publishes `session.status idle` instead of a
                // native `session.turn_finished`; feed the same turn state so
                // partner chat questions reach the PA pre-review path.
                chat.observe(&hub, event.session_id, "session.turn_finished", &event.payload, event.ts);
            }
            let published_turn = published_session.map(|(session, workspace)| {
                let tokens = turn_finished
                    .then(|| dsh_usage.remove(&event.session_id))
                    .flatten()
                    .and_then(|usage| usage.tokens());
                (session, workspace, tokens)
            });
            let gui_interaction = matches!(event.r#type.as_str(), "message" | "interaction.resolved" | "session.turn_completed" | "meta")
                .then(|| ctx.runtimes.snapshot(event.session_id)).flatten().and_then(|dto| {
                    let session = dto["session_uuid"].as_str().or(dto["runtime_session_id"].as_str())?.to_owned();
                    let workspace = dto["cwd"].as_str()?.to_owned();
                    Some((session, workspace, None))
                });
            let Some((session, workspace, tokens)) = native.or(published_turn).or(gui_interaction)
            else {
                user_turns.remove(&event.session_id);
                continue;
            };
            let _write = WRITES.lock().await;
            let Ok((mut revision, mut local)) = load(&hub.store) else {
                continue;
            };
            let runtime = event.session_id.to_string();
            if event.payload.get("relay").is_some()
                || ["system","injected","reflection","is_system","is_injected","system_injected","pa_reflection"].iter().any(|k|event.payload.get(k).is_some_and(|v| !v.is_null() && v!=false))
                || matches!(event.payload["source"].as_str(),Some("system"|"relay"|"reflection"|"pa-reflection"))
                || private(&local.profile, &session, &runtime, &workspace)
            {
                user_turns.remove(&event.session_id);
                continue;
            }
            if published && event.r#type == "message" && event.payload["role"] == "assistant" {
                if let Some(usage) = event.payload.get("usage") {
                    let id = [&event.payload["generation_id"], &usage["generation_id"], &event.payload["id"], &event.payload["message_id"]]
                        .into_iter().find_map(Value::as_str).filter(|id| !id.is_empty());
                    if id.is_none_or(|id| book_usage(&hub, &session, &[id.to_owned()])) {
                        dsh_usage.entry(event.session_id).or_default().add(usage);
                    }
                }
            }
            let detail = tokens.filter(|t| t.total | t.input | t.output | t.cached != 0).or_else(|| turn_finished.then(|| usage_ledger_tokens(
                &hub, &session, &event.session_id.to_string(), event.ts.saturating_sub(86_400_000),
            )).flatten());
            let bot_id = if detail.is_some() || event.payload["role"] == "user" {
                ctx.runtimes
                    .snapshot(event.session_id)
                    .and_then(|dto| dto["bot_id"].as_str().map(str::to_owned))
                    .filter(|id| !id.is_empty())
                    .or_else(|| {
                        super::super::bots::roster(&hub)
                            .ok()?
                            .1
                            .adopted
                            .get(&runtime)
                            .cloned()
                    })
                    .or_else(|| published.then(|| published_bot_id(&hub, &ctx, event.session_id)).filter(|id| !id.is_empty()))
                    .unwrap_or_default()
            } else {
                String::new()
            };
            let action = match event.r#type.as_str() {
                "message" if event.payload["role"] == "user" && event.payload["source_kind"]
                    .as_str().is_none_or(|kind| matches!(kind, "user" | "human" | "retry")) => Some("message"),
                "meta" => event.payload["user_interaction"].as_str()
                    .filter(|action| matches!(*action, "answer" | "plan_response" | "steer" | "stop")),
                "interaction.resolved" if event.payload["actor"] == "user" => Some("answer"),
                "session.turn_completed" | "session.turn_finished"
                    if matches!(event.payload["reason"].as_str(), Some("manual-stop" | "manual_stop")) => Some("stop"),
                _ => None,
            };
            if let Some(action) = action {
                let text = event.payload["text"].as_str().or(event.payload["content"].as_str()).unwrap_or_default();
                if crate::session_relay::incoming(text.trim_start()).is_none()
                    && !text.trim_start().starts_with("<pa-reflection>")
                {
                    let role = ctx.runtimes.snapshot(event.session_id).and_then(|dto| dto["bot_kind"].as_str().or(dto["bot_session_mode"].as_str()).map(str::to_owned));
                    let surface = if role.as_deref() == Some("child") { "subagent" }
                        else if !bot_id.is_empty() { "partner" } else { "session" };
                    record_user_observation(&hub, json!({
                        "id":format!("{session}:{}:{action}",event.seq.unwrap_or(event.ts)),
                        "session":session,"workspace":workspace,"bot_id":bot_id,"surface":surface,
                        "action":action,"timestamp_ms":event.ts,
                        "correction":super::super::pa_reflection::correction_hint(text),
                        "summary":interaction_summary(text),
                    }));
                }
            }
            // Preserve direct user interactions while excluding PA's own
            // activity from the partner ledger and rework reflection.
            if local.pa_session_marker.as_deref() == Some(runtime.as_str())
                || local.pa_main_session_id.as_deref() == Some(runtime.as_str())
            {
                user_turns.remove(&event.session_id);
                continue;
            }
            if let Some(detail) = detail {
                let tokens = effective_tokens(&detail);
                let user_input = user_turns.remove(&event.session_id);
                let user_turn = turn_finished && user_input.is_some();
                let corrected = user_turn && user_input.unwrap_or(false);
                local.eval_ledger.retain(|entry| entry.timestamp_ms >= event.ts.saturating_sub(21 * 86_400_000));
                while local.eval_ledger.len() >= 32_768 {
                    local.eval_ledger.pop_front();
                }
                local.eval_ledger.push_back(TokenLedgerEntry {
                    session: session.clone(),
                    runtime_id: Some(event.session_id),
                    task_type: workspace_task_type(std::path::Path::new(&workspace)).into(),
                    timestamp_ms: event.ts,
                    tokens,
                    input_tokens: detail.input,
                    cached_tokens: detail.cached,
                    output_tokens: detail.output,
                    bot_id: bot_id.clone(),
                    workspace: workspace.clone(),
                    rework_count: u64::from(corrected),
                    user_turn,
                    corrected,
                });
                if save(&hub.store, revision, &local).is_err() {
                    continue;
                }
                revision += 1;
                super::super::ext::evaluate_pa_revisions(&hub);
            }
            if event.r#type != "message" && (!published || turn_finished) {
                if let Some(seq) = event.seq {
                    while local.ledger.len() >= 512 {
                        local.ledger.pop_front();
                    }
                    local.ledger.push_back(ActivityEntry {
                        kind: if event.payload["restart_interrupted"].is_string()
                            || event.payload["outcome"] == "interrupted"
                        {
                            "session.interrupted".into()
                        } else {
                            event.r#type.clone()
                        },
                        session: session.clone(),
                        workspace: workspace.clone(),
                        seq,
                        timestamp_ms: event.ts,
                    });
                    if save(&hub.store, revision, &local).is_err() {
                        continue;
                    }
                }
            }
            if event.r#type == "message" {
                if event.payload["role"] == "user" {
                    let text = event.payload["text"].as_str()
                        .or_else(|| event.payload["content"].as_str()).unwrap_or_default();
                    if crate::session_relay::incoming(text.trim_start()).is_some() || text.trim_start().starts_with("<pa-reflection>") {
                        continue;
                    }
                    // The PA ledger only needs the correction signal. User
                    // norms are admitted by kode_memory::signals, never here.
                    *user_turns.entry(event.session_id).or_default() |=
                        super::super::pa_reflection::correction_hint(text);
                    let text = text.trim_start().to_lowercase();
                    let redo = ["please redo ", "redo this", "重新做", "请重做", "撤回上一"]
                        .iter().any(|signal| text.starts_with(signal));
                    *user_turns.entry(event.session_id).or_default() |= redo;
                }
                continue;
            }
            if event.r#type != "session.turn_finished" && !(published && turn_finished) {
                continue;
            }
            if let Some(seq) = event.seq {
                let _ = super::super::ext::pa_reflect_rework(&hub, &session, seq, event.ts);
            }
        }
    });
}


const USER_OBSERVATIONS: &str = "pa-user-observations";
static USER_OBSERVATION_WRITES: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(in crate::messaging) fn interaction_summary(text: &str) -> String {
    let lowered = text.to_ascii_lowercase();
    if ["password", "api_key", "api key", "secret", "token", "密码", "密钥"]
        .iter().any(|marker| lowered.contains(marker))
    {
        return String::new();
    }
    text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(240).collect()
}

pub(in crate::messaging) fn record_user_observation(hub: &Hub, row: Value) {
    let Ok(_guard) = USER_OBSERVATION_WRITES.lock() else { return };
    let mut rows = user_observations(hub, 511);
    if rows.iter().any(|existing| existing["id"] == row["id"]) {
        return;
    }
    rows.insert(0, row.clone());
    if let Err(error) = hub.ext.store.set_state(USER_OBSERVATIONS, &json!(rows)) {
        tracing::warn!(%error, "could not persist PA user observation");
        return;
    }
    drop(_guard);
    if row["correction"] == true {
        if let (Some(id), Some(note)) = (row["id"].as_str(), row["summary"].as_str().filter(|note| !note.is_empty())) {
            if let Err(error) = super::super::pa_home::mind::distill_event(hub, id, note) {
                tracing::warn!(?error, "could not distill user correction");
            }
        }
    }
}

pub(in crate::messaging) fn user_observations(hub: &Hub, limit: usize) -> Vec<Value> {
    hub.ext.store.state(USER_OBSERVATIONS).ok().flatten().and_then(|value| {
        value.as_array().map(|rows| rows.iter().take(limit).cloned().collect())
    }).unwrap_or_default()
}
