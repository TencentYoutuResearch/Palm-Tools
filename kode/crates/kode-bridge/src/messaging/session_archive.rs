//! Reversible session cleanup. The origin proves delegation and the reply;
//! the execution host makes the final activity and archive decision.
use super::{
    api::{admin, auth, Error, Principal},
    integrations,
    model::{valid_id, Address, Message},
    workspaces::Command,
    Hub,
};
use anyhow::{bail, Context, Result};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

const BATCH: usize = 32;

/// Written in the same transaction as the first assignment. Retries cannot
/// transfer ownership or reset an already settled archive request.
pub(super) fn remember(db: &Connection, message: &Message) -> Result<()> {
    db.execute(
        "INSERT INTO session_delegations(target_node,target_session,parent,assignment_id) VALUES(?1,?2,?3,?4)
         ON CONFLICT(target_node,target_session) DO NOTHING",
        params![message.target.node_id, message.target.session_id, message.source.session_id, message.id],
    )?;
    Ok(())
}

pub(super) fn assignment(hub: &Hub, child: &str) -> Result<Option<(String, String)>> {
    let db = hub.store.db.lock();
    Ok(db.query_row(
        "SELECT parent, assignment_id FROM session_delegations WHERE target_node=?1 AND target_session=?2",
        params![hub.node_id(), child],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional()?)
}

fn check_address(target: &Address) -> Result<()> {
    if !valid_id(&target.node_id) || !valid_id(&target.session_id) {
        bail!("Invalid session address; use kode_sessions_list");
    }
    Ok(())
}

fn check_source(hub: &Hub, parent: &str, target: &Address) -> Result<()> {
    check_address(target)?;
    if target.node_id == hub.node_id() && target.session_id == parent {
        bail!("A session cannot archive itself");
    }
    Ok(())
}

pub(super) async fn archive(
    State(hub): State<Arc<Hub>>,
    headers: HeaderMap,
    Json(target): Json<Address>,
) -> Result<Json<Value>, Error> {
    let Principal::Session(parent) = auth(&hub, &headers)? else {
        return Err(Error(
            StatusCode::FORBIDDEN,
            "Session credential required".into(),
        ));
    };
    if !integrations::settings(&hub)?.messaging_enabled {
        return Err(Error(
            StatusCode::FORBIDDEN,
            "Session communication is disabled in Kode settings".into(),
        ));
    }
    check_source(&hub, &parent, &target)?;
    let result = route(&hub, target, &parent, None).await?;
    Ok(Json(result))
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Completion {
    pub reply_id: String,
    pub assignment_id: String,
}

#[derive(Serialize)]
struct Candidate {
    address: Address,
    reply_id: String,
}

// Require an explicit completion report for the latest assignment from this
// parent. A progress update, a pending decision, and a reply to an earlier
// task must never authorize cleanup.
const FINAL_REPORT: &str = "trim(substr(json_extract(r.body,'$.content'),1,
    instr(json_extract(r.body,'$.content')||char(10),char(10))-1), ' '||char(9)||char(13))
    COLLATE NOCASE IN ('状态：完成','状态: 完成','Status: complete')";
const MATCHED_REPLY: &str = "SELECT r.id AS reply_id,a.id AS task_id,r.rowid AS reply_order FROM messages r
    JOIN messages a ON a.id=json_extract(r.body,'$.in_reply_to')
    JOIN messages initial ON initial.id=d.assignment_id
    WHERE r.source_node=d.target_node AND r.source_session=d.target_session
      AND r.target_node=?1 AND r.target_session=d.parent
      AND a.target_node=d.target_node AND a.target_session=d.target_session
      AND a.source_node=?1 AND a.source_session=d.parent
      AND a.rowid>=initial.rowid AND r.rowid>a.rowid
      AND (d.archived_request IS NULL OR a.rowid>COALESCE((SELECT rowid FROM messages WHERE id=d.archived_request),a.rowid))
      AND json_extract(r.body,'$.status') IN ('received','delivering','accepted')
      AND NOT EXISTS (SELECT 1 FROM messages m
        WHERE m.target_node=d.target_node AND m.target_session=d.target_session AND m.rowid>a.rowid)";
fn completion_query() -> String {
    format!("{MATCHED_REPLY} AND {FINAL_REPORT}")
}

fn report_is_final(hub: &Hub, reply_id: &str) -> Result<bool> {
    Ok(hub.store.db.lock().query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM messages r WHERE r.id=?1 AND {FINAL_REPORT})"),
        [reply_id],
        |row| row.get(0),
    )?)
}

pub(super) async fn candidates(
    State(hub): State<Arc<Hub>>,
    headers: HeaderMap,
) -> Result<Json<Value>, Error> {
    let Principal::Session(parent) = auth(&hub, &headers)? else {
        return Err(Error(
            StatusCode::FORBIDDEN,
            "Session credential required".into(),
        ));
    };
    let settings = integrations::settings(&hub)?;
    if !settings.messaging_enabled || !settings.auto_archive_delegated_sessions {
        return Ok(Json(json!({"enabled":false,"candidates":[]})));
    }
    Ok(Json(
        json!({"enabled":true,"candidates":ready(&hub,&parent)?}),
    ))
}

fn ready(hub: &Hub, parent: &str) -> Result<Vec<Candidate>> {
    let db = hub.store.db.lock();
    let replies = completion_query();
    let sql = format!(
        "SELECT d.target_node,d.target_session,
        (SELECT reply_id FROM ({replies}) ORDER BY reply_order DESC LIMIT 1) AS reply
        FROM session_delegations d WHERE d.parent=?2 AND reply IS NOT NULL
        ORDER BY d.rowid LIMIT ?3"
    );
    let mut query = db.prepare(&sql)?;
    let rows = query.query_map(params![hub.node_id(), parent, BATCH], |row| {
        Ok(Candidate {
            address: Address {
                node_id: row.get(0)?,
                session_id: row.get(1)?,
            },
            reply_id: row.get(2)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Cleanup {
    parent: String,
    target: Address,
    reply_id: String,
}

/// Only the host may report that the parent finished after reading the reply.
/// Recheck the setting and durable ownership at dispatch, independent of the
/// candidate preview.
pub(super) async fn cleanup(
    State(hub): State<Arc<Hub>>,
    headers: HeaderMap,
    Json(input): Json<Cleanup>,
) -> Result<Json<Value>, Error> {
    admin(&hub, &headers)?;
    run_cleanup(&hub, input)
        .await
        .map(Json)
        .map_err(Error::from)
}

async fn run_cleanup(hub: &Arc<Hub>, input: Cleanup) -> Result<Value> {
    let settings = integrations::settings(hub)?;
    if !settings.messaging_enabled || !settings.auto_archive_delegated_sessions {
        return Ok(json!({"archived":false}));
    }
    check_source(hub, &input.parent, &input.target)?;
    let (proof, _remote_fence) = {
        let _gate = hub.gate.lock();
        let db = hub.store.db.lock();
        let replies = completion_query();
        let query = format!("SELECT (SELECT task_id FROM ({replies}) WHERE reply_id=?5) AS task
            FROM session_delegations d WHERE d.target_node=?3 AND d.target_session=?4 AND d.parent=?2");
        let assignment_id: Option<String> = db
            .query_row(
                &query,
                params![
                    hub.node_id(),
                    input.parent,
                    input.target.node_id,
                    input.target.session_id,
                    input.reply_id
                ],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()
            .context("Cannot verify delegation completion")?
            .flatten();
        let Some(assignment_id) = assignment_id else {
            return Ok(json!({"archived":false}));
        };
        // While a remote cleanup is in flight, do not queue a new message on
        // this authority that could be overtaken by the archive command.
        let fence = if input.target.node_id != hub.node_id() {
            if !hub.archiving.lock().insert(input.target.clone()) {
                return Ok(json!({"archived":false,"skipped":"busy"}));
            }
            Some(ArchiveGuard(hub, std::slice::from_ref(&input.target)))
        } else {
            None
        };
        (
            Completion {
                assignment_id,
                reply_id: input.reply_id,
            },
            fence,
        )
    };
    let result = route(
        hub,
        input.target.clone(),
        &input.parent,
        Some(proof.clone()),
    )
    .await?;
    if result["archived"] == true || result["skipped"] == "pinned" {
        hub.store.db.lock().execute(
            "UPDATE session_delegations SET archived_request=?1 WHERE target_node=?2 AND target_session=?3 AND parent=?4",
            params![proof.assignment_id, input.target.node_id, input.target.session_id, input.parent],
        ).context("Cannot settle delegation cleanup")?;
    }
    Ok(result)
}

pub(super) async fn after_terminal_turn(
    hub: &Arc<Hub>,
    runtime_id: u64,
    cursor: u64,
) -> Result<()> {
    let settings = integrations::settings(hub)?;
    if !settings.messaging_enabled || !settings.auto_archive_delegated_sessions {
        return Ok(());
    }
    let ctx = hub.ctx.upgrade().context("Kode service is stopping")?;
    let is_terminal = ctx
        .runtimes
        .snapshot(runtime_id)
        .is_some_and(|dto| dto["runtime"] == "gui")
        || ctx.sessions.lock().contains_key(&runtime_id);
    if !is_terminal {
        return Ok(());
    }
    let seeds = terminal_parents(hub, runtime_id)?;
    if seeds.is_empty() {
        return Ok(());
    }
    let history = ctx.runtimes.history(runtime_id, 0, 200)?;
    for parent in seeds {
        for candidate in ready(hub, &parent)? {
            let Some(reply) = hub.store.get(&candidate.reply_id)? else {
                continue;
            };
            let input = super::native_message_input(&reply);
            let text = crate::text_input_body(&input);
            if !history.iter().any(|event| {
                event.ts <= cursor
                    && event.r#type == "message"
                    && event.payload["role"] == "user"
                    && event.payload["text"]
                        .as_str()
                        .is_some_and(|value| value.trim() == text.trim())
            }) {
                continue;
            }
            let work = Cleanup {
                parent: parent.clone(),
                target: candidate.address,
                reply_id: candidate.reply_id,
            };
            if let Err(error) = run_cleanup(hub, work).await {
                tracing::debug!(%error, "terminal delegated session cleanup skipped");
            }
        }
    }
    Ok(())
}

fn terminal_parents(hub: &Hub, id: u64) -> Result<Vec<String>> {
    let addresses = hub
        .native
        .lock()
        .iter()
        .filter(|(_, runtime)| **runtime == id)
        .map(|(key, _)| key.to_owned())
        .collect::<Vec<_>>();
    let gui = format!("kode:runtime:gui:{id}");
    let db = hub.store.db.lock();
    let mut query =
        db.prepare("SELECT DISTINCT parent FROM session_delegations WHERE parent=?1")?;
    let mut out = Vec::new();
    for address in std::iter::once(gui).chain(addresses) {
        if !out.contains(&address) && query.exists([&address])? {
            out.push(address);
        }
    }
    Ok(out)
}

async fn route(
    hub: &Arc<Hub>,
    target: Address,
    parent: &str,
    completion: Option<Completion>,
) -> Result<Value> {
    if !hub.directory()?.iter().any(|row| row.address == target) {
        bail!("Session not found; refresh kode_sessions_list");
    }
    if hub.stopped.load(std::sync::atomic::Ordering::Relaxed) {
        bail!("Kode service is stopping");
    }
    let source = Address {
        node_id: hub.node_id().to_owned(),
        session_id: parent.to_owned(),
    };
    if target.node_id == hub.node_id() {
        local(hub, &source, &target.session_id, completion).await
    } else {
        let command = Command::ArchiveSession {
            source_session: source.session_id,
            session_id: target.session_id.clone(),
            completion,
        };
        let result = hub.workspace(&target.node_id, command).await?;
        if result["address"] != json!(target) {
            bail!("Remote Kode host did not confirm the session archive result");
        }
        Ok(result)
    }
}

pub(super) async fn from_peer(
    hub: &Hub,
    peer: &str,
    source_session: String,
    session_id: String,
    completion: Option<Completion>,
) -> Result<Value> {
    // Session messaging alone is not administrative authority on another
    // computer. An execution node recognizes its enrolled controlling node.
    if super::agent_authority::node(hub)?.as_deref() != Some(peer) {
        bail!("The requesting node is not this execution Host's paired controller");
    }
    local(
        hub,
        &Address {
            node_id: peer.to_owned(),
            session_id: source_session,
        },
        &session_id,
        completion,
    )
    .await
}

struct ArchiveGuard<'a>(&'a Hub, &'a [Address]);
impl Drop for ArchiveGuard<'_> {
    fn drop(&mut self) {
        let mut archiving = self.0.archiving.lock();
        for address in self.1 {
            archiving.remove(address);
        }
    }
}

pub(super) async fn local(
    hub: &Hub,
    source: &Address,
    session: &str,
    completion: Option<Completion>,
) -> Result<Value> {
    check_address(source)?;
    let target = Address {
        node_id: hub.node_id().into(),
        session_id: session.into(),
    };
    check_address(&target)?;
    if *source == target {
        bail!("A session cannot archive itself");
    }
    let ctx = hub.ctx.upgrade().context("Kode service is stopping")?;
    let row = hub
        .store
        .sessions()?
        .into_iter()
        .find(|row| row.address == target)
        .context("Session not found on its execution Host")?;
    let result = |reason: &str| json!({"address":target,"archived":false,"skipped":reason});
    let native_id = { hub.native.lock().get(session).copied() };
    let live_native_uuid = native_id.and_then(|id| {
        ctx.sessions
            .lock()
            .get(&id)
            .and_then(|s| s.session_id.clone())
    });
    let aliases = ctx.runtimes.expand_aliases(
        session,
        &live_native_uuid.iter().cloned().collect::<Vec<_>>(),
    );
    let known_runtime_id = ctx.runtimes.resolve_any("dsh", session, &aliases);
    let runtime = known_runtime_id.and_then(|id| ctx.runtimes.snapshot(id));
    let archive_id = runtime
        .as_ref()
        .and_then(|dto| dto["runtime_session_id"].as_str())
        .unwrap_or(session);
    let stable_id = runtime
        .as_ref()
        .and_then(|dto| dto["session_uuid"].as_str())
        .or(live_native_uuid.as_deref())
        .unwrap_or(archive_id);
    // Fence every registered identity of the execution target, including a
    // retained terminal projection of a DSH conversation.
    let mut identities = aliases
        .iter()
        .map(|alias| Address {
            node_id: target.node_id.clone(),
            session_id: alias.clone(),
        })
        .collect::<Vec<_>>();
    identities.push(target.clone());
    if let Some(id) = known_runtime_id {
        identities.push(Address {
            node_id: target.node_id.clone(),
            session_id: format!("kode:runtime:gui:{id}"),
        });
    }
    if let Some(id) = native_id.or(known_runtime_id) {
        identities.extend(
            hub.native
                .lock()
                .iter()
                .filter(|(_, runtime)| **runtime == id)
                .map(|(session, _)| Address {
                    node_id: target.node_id.clone(),
                    session_id: session.clone(),
                }),
        );
    }
    if identities.contains(source) {
        bail!("A session cannot archive itself");
    }
    let _guard = {
        let _gate = hub.gate.lock();
        let settings = integrations::settings(hub)?;
        if completion.is_some()
            && source.node_id == hub.node_id()
            && !settings.auto_archive_delegated_sessions
        {
            return Ok(result("disabled"));
        }
        if !settings.messaging_enabled {
            bail!("Session communication is disabled in Kode settings");
        }
        for address in &identities {
            if has_pending(hub, &address.session_id)? {
                if completion.is_some() {
                    return Ok(result("pending"));
                }
                bail!("The target session has pending messages");
            }
        }
        if let Some(ref proof) = completion {
            let assignment = hub
                .store
                .get(&proof.assignment_id)?
                .filter(|m| m.target == target && m.source == *source);
            let reply = hub.store.get(&proof.reply_id)?.filter(|m| {
                m.target == *source
                    && m.source == target
                    && m.in_reply_to.as_deref() == Some(&proof.assignment_id)
            });
            if assignment.is_none() || reply.is_none() || !report_is_final(hub, &proof.reply_id)? {
                return Ok(result("unverified"));
            }
            for address in &identities {
                if has_later_input(hub, &address.session_id, &proof.assignment_id)? {
                    return Ok(result("pending"));
                }
            }
        }
        let mut archiving = hub.archiving.lock();
        if identities.iter().any(|address| archiving.contains(address)) {
            if completion.is_some() {
                return Ok(result("busy"));
            }
            bail!("Session archive is already in progress");
        }
        archiving.extend(identities.iter().cloned());
        ArchiveGuard(hub, &identities)
    };
    if completion.is_some() {
        let ids = [session, archive_id, stable_id];
        let runtime_id = known_runtime_id.or(native_id);
        let roster = super::bots::roster(hub)?.1;
        if roster.bots.iter().any(|bot| {
            bot.main_session
                .as_ref()
                .is_some_and(|main| ids.contains(&main.session_id.as_str()))
        }) {
            return Ok(result("pending"));
        }
        for id in ids {
            if hub.ext.store.has_open_session_task(runtime_id, id)? {
                return Ok(result("pending"));
            }
        }
        if let Some(id) = runtime_id {
            if hub
                .ext
                .store
                .run_by_session(id)?
                .is_some_and(|run| run.finished.is_none())
            {
                return Ok(result("pending"));
            }
        }
    }
    // Prefer the exact live owner. A DSH identity that migrated to a terminal
    // must not be archived behind the terminal's back.
    if row.runtime == "dsh" && runtime.as_ref().is_none_or(|dto| dto["runtime"] == "dsh") {
        let payload = if let Some(proof) = completion {
            let reply = hub
                .store
                .get(&proof.reply_id)?
                .context("Completion reply vanished")?;
            json!({"automatic":true,"assignment_id":proof.assignment_id,"reply_at":reply.created_at})
        } else {
            json!({})
        };
        let request = uuid::Uuid::new_v4().to_string();
        let value = ctx
            .runtimes
            .request(
                "dsh",
                Some(archive_id),
                "archive_session",
                payload,
                &request,
            )
            .await
            .context("The DSH execution Host could not archive the session")?;
        if value["archived"] == true {
            // A cold session may still have a lease from before the archive.
            // Serialize with re-registration and recheck in case it was restored.
            let _gate = hub.gate.lock();
            let workspaces = hub.store.document("workspaces")?;
            let lifecycle = hub.store.document(super::session_lifecycle::DOCUMENT)?;
            let archived = super::session_catalog::ArchiveLookup::from_projection(&workspaces, &lifecycle);
            if [session, archive_id, stable_id].into_iter().any(|id| archived.contains_id(id)) {
                hub.store.offline(session)?;
                if archive_id != session {
                    hub.store.offline(archive_id)?;
                }
            }
            return Ok(json!({"address":target,"archived":true}));
        }
        if let Some(reason) = value["skipped"]
            .as_str()
            .filter(|_| value["archived"] == false)
        {
            return Ok(result(reason));
        }
        bail!("Update the DSH execution Host to support session archiving");
    }
    if row.runtime != "kode" && runtime.as_ref().is_none_or(|dto| dto["runtime"] != "gui") {
        bail!("This session runtime does not support archive");
    }
    if completion.is_some() && !terminal_completed(hub, known_runtime_id.or(native_id))? {
        return Ok(result("pending"));
    }
    archive_terminal(
        hub,
        &ctx,
        &target,
        known_runtime_id,
        native_id,
        stable_id,
        completion.is_some(),
    )
    .await
}

fn has_pending(hub: &Hub, session: &str) -> Result<bool> {
    Ok(hub.store.pending_count(session)? > 0 || hub.store.db.lock().query_row(
        "SELECT EXISTS(SELECT 1 FROM messages WHERE target_node=?1 AND target_session=?2 AND json_extract(body,'$.status') IN ('queued','received','delivering','uncertain') AND json_extract(body,'$.expires_at')>?3)",
        params![hub.node_id(), session, super::model::now()], |row| row.get(0),
    )?)
}

fn has_later_input(hub: &Hub, session: &str, assignment: &str) -> Result<bool> {
    // On a remote host message timestamps come from different clocks. Use
    // the local commit order, and reject any later request from any peer.
    Ok(hub.store.db.lock().query_row(
        "SELECT EXISTS(SELECT 1 FROM messages WHERE target_node=?1 AND target_session=?2 AND rowid>(SELECT rowid FROM messages WHERE id=?3))",
        params![hub.node_id(), session, assignment], |row| row.get(0),
    )?)
}

fn terminal_completed(hub: &Hub, id: Option<u64>) -> Result<bool> {
    let Some(id) = id else {
        return Ok(false);
    };
    Ok(hub
        .ext
        .store
        .last_session_lifecycle(id)?
        .is_some_and(|(kind, payload)| {
            kind == "session.turn_completed" && payload["outcome"] == "idle"
        }))
}

async fn archive_terminal(
    hub: &Hub,
    ctx: &crate::Ctx,
    target: &Address,
    runtime_id: Option<u64>,
    local_id: Option<u64>,
    stable_id: &str,
    automatic: bool,
) -> Result<Value> {
    if stable_id.is_empty() || stable_id.starts_with("kode:") || stable_id.starts_with("gui:") {
        bail!("The terminal has no saved conversation to archive");
    }
    let backend = local_id
        .and_then(|id| {
            ctx.sessions
                .lock()
                .get(&id)
                .map(|row| row.backend_key.clone())
        })
        .or_else(|| {
            runtime_id
                .and_then(|id| ctx.runtimes.snapshot(id))
                .and_then(|row| row["backend_key"].as_str().map(str::to_owned))
        })
        .context("The terminal's saved backend is unavailable")?;
    let index = hub.store.document("session-index")?;
    let matches = |tab: &Value| {
        tab["session_id"] == stable_id
            && tab["backend_key"] == backend
            && (tab["endpoint_id"].is_null() || tab["endpoint_id"]["kind"] == "local")
    };
    let indexed = index
        .pointer("/value/native_sessions")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .chain(
            index
                .pointer("/value/gui/tabs")
                .and_then(Value::as_array)
                .into_iter()
                .flatten(),
        )
        .find(|tab| matches(tab))
        .context("The terminal is missing from saved conversations")?;
    let generated = super::session_catalog::native_archive_id(&backend, stable_id);
    let archive_key = indexed["dsh_session_id"].as_str().unwrap_or(&generated);
    let workspaces = hub.store.document("workspaces")?;
    let archive = workspaces
        .pointer("/value/global/archivedSessionIds")
        .and_then(Value::as_array);
    if archive.is_some_and(|ids| ids.iter().any(|id| id == archive_key || id == stable_id)) {
        return Ok(json!({"address":target,"archived":true}));
    }
    let pinned = workspaces
        .pointer("/value/global/pinnedSessionIds")
        .and_then(Value::as_array);
    if automatic
        && pinned.is_some_and(|ids| ids.iter().any(|id| id == archive_key || id == stable_id))
    {
        return Ok(json!({"address":target,"archived":false,"skipped":"pinned"}));
    }
    if let Some(id) = local_id.filter(|id| ctx.sessions.lock().contains_key(id)) {
        crate::archive_idle_terminal(ctx, id, stable_id).map_err(anyhow::Error::msg)?;
    } else if let Some(id) = runtime_id {
        let result = ctx
            .runtimes
            .command_direct(
                id,
                "archive_terminal_session",
                json!({"session_uuid":stable_id}),
                &uuid::Uuid::new_v4().to_string(),
            )
            .await?;
        if result["accepted"] != true {
            bail!("The terminal runtime did not confirm archive");
        }
    } else {
        bail!("The terminal runtime is unavailable");
    }
    for _ in 0..6 {
        let row = super::workspaces::ensure(hub)?;
        let revision = row["revision"]
            .as_u64()
            .context("Missing workspace revision")?;
        let mut value = row["value"].clone();
        let ids = value["global"]["archivedSessionIds"]
            .as_array_mut()
            .context("Invalid workspace archive state")?;
        if !ids.iter().any(|id| id == archive_key || id == stable_id) {
            ids.push(json!(archive_key));
        }
        if let Some(pinned) = value["global"]["pinnedSessionIds"].as_array_mut() {
            pinned.retain(|id| id != archive_key && id != stable_id);
        }
        match super::session_lifecycle::save_workspace_archive(hub, revision, value) {
            Ok(_) => return Ok(json!({"address":target,"archived":true})),
            Err(error) if error.to_string().contains("configuration changed") => continue,
            Err(error) => return Err(error),
        }
    }
    bail!("Workspace archive state changed concurrently; retry")
}

#[cfg(test)]
mod tests {
    use super::super::model::{RegisterRequest, SendRequest, Status};
    use super::*;
    use axum::http::header::AUTHORIZATION;

    struct Fixture {
        hub: Arc<Hub>,
        ctx: Arc<crate::Ctx>,
        _dir: tempfile::TempDir,
    }

    impl Fixture {
        fn new(node: &str, peers: Vec<super::super::Peer>) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let ctx = crate::build_test_ctx(Default::default(), "fixture-admin".into());
            let hub = Hub::open_with_agent_home(
                super::super::Config {
                    node_id: node.into(),
                    database: dir.path().join("messages.sqlite"),
                    peers,
                },
                &ctx,
                dir.path().join("agent-home"),
            )
            .unwrap();
            Self {
                hub,
                ctx,
                _dir: dir,
            }
        }

        fn address(&self, session: &str) -> Address {
            Address {
                node_id: self.hub.node_id().into(),
                session_id: session.into(),
            }
        }

        fn register(&self, session: &str, runtime: &str) -> String {
            self.hub
                .store
                .register(RegisterRequest {
                    session_id: session.into(),
                    title: session.into(),
                    runtime: runtime.into(),
                    owner_token: None,
                })
                .unwrap()
                .owner_token
        }

        fn send(
            &self,
            from: &str,
            to: &str,
            content: &str,
            replying: Option<&Message>,
            managed: bool,
        ) -> Message {
            let request = SendRequest {
                relation: None,
                source: None,
                target: self.address(to),
                content: content.into(),
                title: None,
                idempotency_key: uuid::Uuid::new_v4().to_string(),
                in_reply_to: replying.map(|m| m.id.clone()),
                interrupt: true,
                ttl_seconds: 600,
            };
            let mut message = if managed {
                self.hub.send_assignment(from, request)
            } else {
                self.hub.send(from, request)
            }
            .unwrap();
            message.status = Status::Accepted;
            self.hub.store.save(&message).unwrap();
            message
        }

        fn enabled(&self, value: bool) {
            integrations::change(
                &self.hub,
                integrations::Change {
                    auto_archive_delegated_sessions: Some(value),
                    ..Default::default()
                },
            )
            .unwrap();
        }

        async fn candidates(&self, token: &str) -> Value {
            let mut headers = HeaderMap::new();
            headers.insert(AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
            candidates(State(self.hub.clone()), headers)
                .await
                .ok()
                .unwrap()
                .0
        }

        fn dsh_host(&self) {
            self.ctx
                .runtimes
                .publish(
                    &self.ctx,
                    serde_json::from_value(json!({
                        "boot_id":"fixture","runtime":"dsh","sessions":[
                            {"session_id":"child","dto":{"status":"idle","session_uuid":"child"}}
                        ],
                    }))
                    .unwrap(),
                )
                .unwrap();
        }

        async fn next_command(&self) -> Value {
            tokio::time::timeout(std::time::Duration::from_secs(2), async {
                loop {
                    let result = self.ctx.runtimes.claim("dsh", "fixture").unwrap();
                    if let Some(command) = result["commands"].as_array().unwrap().first() {
                        return command.clone();
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap()
        }
    }

    #[tokio::test]
    async fn only_explicit_current_reports_from_a_managed_child_are_candidates() {
        let f = Fixture::new("local", vec![]);
        let parent = f.register("parent", "dsh");
        let other = f.register("someone-else", "dsh");
        f.register("child", "dsh");
        f.register("unmanaged", "dsh");
        let task = f.send("parent", "child", "Task", None, true);
        let unrelated = f.send("parent", "unmanaged", "Manual handoff", None, false);
        f.send(
            "unmanaged",
            "parent",
            "状态：完成\nIt works.",
            Some(&unrelated),
            false,
        );
        f.send(
            "child",
            "parent",
            "状态：受阻\nWaiting for CI.",
            Some(&task),
            false,
        );
        assert_eq!(
            f.candidates(&parent).await,
            json!({"enabled":false,"candidates":[]})
        );
        f.enabled(true);
        assert_eq!(f.candidates(&parent).await["candidates"], json!([]));
        let reply = f.send(
            "child",
            "parent",
            "状态：完成\r\nValidated.",
            Some(&task),
            false,
        );
        assert_eq!(
            f.candidates(&parent).await["candidates"],
            json!([{"address":f.address("child"),"reply_id":reply.id}])
        );
        assert_eq!(f.candidates(&other).await["candidates"], json!([]));
        let later = f.send("parent", "child", "One more change", None, false);
        assert_eq!(f.candidates(&parent).await["candidates"], json!([]));
        f.send(
            "child",
            "parent",
            "Status: complete\nOld task.",
            Some(&task),
            false,
        );
        assert_eq!(f.candidates(&parent).await["candidates"], json!([]));
        let latest = f.send(
            "child",
            "parent",
            "Status: complete\nFollow-up finished.",
            Some(&later),
            false,
        );
        assert_eq!(
            f.candidates(&parent).await["candidates"][0]["reply_id"],
            latest.id
        );
    }

    #[tokio::test]
    async fn durable_cleanup_waits_for_its_runtime_receipt_and_does_not_reuse_old_proof() {
        let f = Fixture::new("local", vec![]);
        let parent = f.register("parent", "dsh");
        f.register("child", "dsh");
        let task = f.send("parent", "child", "Task", None, true);
        let reply = f.send(
            "child",
            "parent",
            "Status: complete\nDone.",
            Some(&task),
            false,
        );
        let cleanup = || Cleanup {
            parent: "parent".into(),
            target: f.address("child"),
            reply_id: reply.id.clone(),
        };
        assert_eq!(
            run_cleanup(&f.hub, cleanup()).await.unwrap(),
            json!({"archived":false})
        );
        f.enabled(true);
        f.dsh_host();
        let (result, _) = tokio::join!(run_cleanup(&f.hub, cleanup()), async {
            let command = f.next_command().await;
            assert_eq!(command["kind"], "archive_session");
            assert_eq!(command["session_id"], "child");
            assert_eq!(command["payload"]["assignment_id"], task.id);
            // Work is fenced for the lifetime of the archive operation.
            assert!(f.hub.archiving.lock().contains(&f.address("child")));
            f.ctx
                .runtimes
                .settle(
                    "dsh",
                    "fixture",
                    command["id"].as_str().unwrap(),
                    json!({"value":{"archived":true}}),
                )
                .unwrap();
        });
        assert_eq!(
            result.unwrap(),
            json!({"address":f.address("child"),"archived":true})
        );
        assert!(!f.hub.archiving.lock().contains(&f.address("child")));
        assert_eq!(f.candidates(&parent).await["candidates"], json!([]));
        assert_eq!(
            run_cleanup(&f.hub, cleanup()).await.unwrap(),
            json!({"archived":false})
        );
        let new_task = f.send("parent", "child", "New work after restore", None, false);
        let new_reply = f.send(
            "child",
            "parent",
            "Status: complete\nDone again.",
            Some(&new_task),
            false,
        );
        assert_eq!(
            f.candidates(&parent).await["candidates"][0]["reply_id"],
            new_reply.id
        );
    }

    #[tokio::test]
    async fn manual_archive_never_accepts_self_and_remote_requires_the_paired_controller() {
        let f = Fixture::new(
            "worker",
            vec![super::super::Peer {
                node_id: "controller".into(),
                url: None,
                ssh: None,
                link_token: "fixture-link-token-at-least-32-bytes".into(),
            }],
        );
        f.register("child", "dsh");
        assert!(route(&f.hub, f.address("child"), "child", None)
            .await
            .unwrap_err()
            .to_string()
            .contains("itself"));
        assert!(
            from_peer(&f.hub, "controller", "parent".into(), "child".into(), None)
                .await
                .unwrap_err()
                .to_string()
                .contains("paired controller")
        );
        super::super::agent_authority::enroll(&f.hub, "controller").unwrap();
        f.dsh_host();
        let (result, _) = tokio::join!(
            from_peer(&f.hub, "controller", "parent".into(), "child".into(), None),
            async {
                let command = f.next_command().await;
                f.ctx
                    .runtimes
                    .settle(
                        "dsh",
                        "fixture",
                        command["id"].as_str().unwrap(),
                        json!({"value":{"archived":true}}),
                    )
                    .unwrap();
            }
        );
        assert_eq!(
            result.unwrap(),
            json!({"address":f.address("child"),"archived":true})
        );
    }
    #[tokio::test]
    async fn dsh_archive_marks_the_registration_offline_until_reactivation() {
        let f = Fixture::new("local", vec![]);
        f.register("parent", "dsh");
        let owner_token = f.register("child", "dsh");
        f.dsh_host();
        let target = f.address("child");
        let (result, saved) = tokio::join!(route(&f.hub, target.clone(), "parent", None), async {
            let command = f.next_command().await;
            assert_eq!(command["kind"], "archive_session");
            let workspaces = super::super::workspaces::ensure(&f.hub).unwrap();
            let mut value = workspaces["value"].clone();
            value["global"]["archivedSessionIds"] = json!(["child"]);
            let saved = f.hub.store.save_document("workspaces", workspaces["revision"].as_u64().unwrap(), value).unwrap();
            f.ctx.runtimes.settle("dsh", "fixture", command["id"].as_str().unwrap(),
                json!({"value":{"archived":true}})).unwrap();
            saved
        });
        assert_eq!(result.unwrap(), json!({"address":target,"archived":true}));
        let online = |id: &str| f.hub.store.sessions().unwrap().iter()
            .find(|info| info.address.session_id == id).unwrap().online;
        assert!(!online("child"));
        assert!(online("parent"));

        let mut value = saved["value"].clone();
        value["global"]["archivedSessionIds"] = json!([]);
        f.hub.store.save_document("workspaces", saved["revision"].as_u64().unwrap(), value).unwrap();
        f.hub.store.register(RegisterRequest {
            session_id: "child".into(), title: "child".into(), runtime: "dsh".into(), owner_token: Some(owner_token),
        }).unwrap();
        assert!(online("child"));
    }

    #[tokio::test]
    async fn idle_terminal_archive_preserves_saved_identity_and_refuses_busy_or_changed_threads() {
        let f = Fixture::new("local", vec![]);
        f.register("caller", "dsh");
        f.register("kode:fixture:thread", "kode");
        let id = 7;
        let mut terminal = kode_core::session::Session::structured(
            id,
            "fixture",
            "not-executed",
            f._dir.path(),
            "thread".into(),
            "fixture-model".into(),
        );
        terminal.mark_turn_start();
        f.ctx.sessions.lock().insert(id, terminal);
        f.hub.native.lock().insert("kode:fixture:thread".into(), id);
        let target = f.address("kode:fixture:thread");
        f.hub.store.save_document("session-index", 0, json!({
            "version":1, "gui":{"tabs":[{"backend_key":"fixture","session_id":"thread","cwd":f._dir.path(),"title":"Saved"}]},
            "native_sessions":[{"backend_key":"fixture","session_id":"thread","cwd":f._dir.path(),"title":"Saved","dsh_session_id":"saved-thread"}]
        })).unwrap();
        assert!(route(&f.hub, target.clone(), "caller", None)
            .await
            .unwrap_err()
            .to_string()
            .contains("active work"));
        {
            let mut sessions = f.ctx.sessions.lock();
            let terminal = sessions.get_mut(&id).unwrap();
            terminal.mark_turn_end();
            terminal.state.status = crate::CoreStatus::Idle;
        }
        assert!(crate::archive_idle_terminal(&f.ctx, id, "other-thread")
            .unwrap_err()
            .contains("changed"));
        let result = route(&f.hub, target.clone(), "caller", None).await.unwrap();
        assert_eq!(result, json!({"address":target,"archived":true}));
        assert!(!f.ctx.sessions.lock().contains_key(&id));
        assert_eq!(
            f.hub.store.document("workspaces").unwrap()["value"]["global"]["archivedSessionIds"],
            json!(["saved-thread"])
        );
        let history = f.ctx.bus.history_for(id, 0, 10, None);
        assert!(history
            .iter()
            .any(|event| event.payload["reason"] == "archived"));
    }
}
