use super::{pa_audit, pa_dispatch, pa_proxy, session_tools::CallerCtx, Error, Result};
use crate::messaging::{pa_local, Hub, SendRequest};
use axum::http::StatusCode;
use serde_json::{json, Value};
use std::sync::Arc;

pub(super) async fn send(hub: &Arc<Hub>, ctx: &Arc<crate::Ctx>, caller: &CallerCtx, args: &Value) -> Result<Value> {
    let invalid = || Error(StatusCode::UNPROCESSABLE_ENTITY, "Expected one verified PA dispatch, task, or session".into());
    let keys: Vec<_> = ["task_id", "dispatch_id", "session_id"].into_iter()
        .filter_map(|field| args[field].as_str().map(|value| (field, value)))
        .collect();
    let [(field, key)] = keys.as_slice() else { return Err(invalid()) };
    let dispatch = match *field {
        "task_id" => {
            let task = hub.ext.store.task(&super::tasks::resolve_id(hub, key, None)?)?.ok_or_else(invalid)?;
            if let Some(dispatch) = task.payload["pa_dispatch"]["dispatch_id"].as_str() {
                dispatch.to_owned()
            } else {
                let node = task.payload["session_node_id"].as_str().unwrap_or(hub.node_id());
                let session = if hub.is_local_node(Some(node)) {
                    task.session_id.and_then(|id| super::relay::session_principal(hub, id))
                        .or(task.session_uuid)
                        .or_else(|| crate::messaging::bots::resolve(hub, &task.bot).ok()
                            .and_then(|(bot, _)| super::relay::main_principal(hub, &bot)))
                } else {
                    task.session_uuid
                }.ok_or_else(invalid)?;
                return send_to_session(hub, caller, args, node, &session);
            }
        },
        "dispatch_id" => (*key).to_owned(),
        _ => {
            let mut rows = pa_local::contacts(hub).into_iter().filter(|contact| contact.mode == "task"
                && [&contact.target_session_id, &contact.messaging_session_id, &contact.target_session_uuid]
                    .into_iter().any(|id| id.as_deref() == Some(*key)));
            if let Some(row) = rows.next() {
                if rows.next().is_some() {
                    return send_to_session(hub, caller, args, &row.device_id,
                        row.messaging_session_id.as_deref().ok_or_else(invalid)?);
                }
                row.dispatch_id
            } else {
                if let Some(id) = hub.ext.store.state(&format!("pa-child-dispatch:{key}"))?
                    .and_then(|value| value.as_str().map(str::to_owned)) {
                    id
                } else {
                    let principal = key.parse().ok().and_then(|id| super::relay::session_principal(hub, id));
                    return send_to_session(hub, caller, args, hub.node_id(), principal.as_deref().unwrap_or(key));
                }
            }
        }
    };
    let assignment = hub.store.get(&dispatch)?.ok_or_else(invalid)?;
    if !hub.is_local_node(Some(&assignment.source.node_id)) {
        return Err(invalid());
    }
    let mut target = assignment.target.clone();
    if let Some(child) = pa_local::accepted_child(&assignment) {
        target.session_id = child.into();
    }
    if !pa_audit::public_pair(hub, &caller.session_id, &target.session_id, None) {
        return Err(invalid());
    }
    let message = args["message"].as_str().ok_or_else(invalid)?;
    let key = args["idempotency_key"].as_str().ok_or_else(invalid)?;
    let mode = args["mode"].as_str().unwrap_or("steer");
    if !matches!(mode, "steer" | "rework" | "followup") || pa_proxy::risk::redline(message) {
        return Err(Error(StatusCode::UNPROCESSABLE_ENTITY, "This instruction requires owner review".into()));
    }
    if !crate::messaging::model::valid_id(key) || message.trim().is_empty() || message.len() > 16 * 1024 {
        return Err(invalid());
    }
    let images = args["images"].as_array().cloned().unwrap_or_default();
    if images.len() > 16 || images.iter().any(|image| !crate::session_images::is_cached(image)) {
        return Err(Error(StatusCode::UNPROCESSABLE_ENTITY, "Expected up to 16 cached image references".into()));
    }
    if mode == "steer" && images.is_empty() && hub.is_local_node(Some(&target.node_id)) {
        if let Ok(crate::hosted_sessions::SessionTarget::Runtime { id, .. }) =
            crate::hosted_sessions::resolve_session_target(ctx, &target.session_id, Some("input")).await
        {
            if !pa_audit::public_pair(hub, &caller.session_id, &target.session_id, Some(&id.to_string())) {
                return Err(invalid());
            }
            use kode_relay_protocol::InputMode;
            let request = format!("pa-steer-{}", super::store::digest(&json!([dispatch, key]).to_string()));
            let payload = |mode| crate::hosted_sessions::input_payload(message, Some(mode));
            let response = ctx.runtimes.command_direct(id, "input", payload(InputMode::Steer), &request).await;
            let response = match response {
                Err(error) if error.to_string().contains("steer_unsupported") => {
                    ctx.runtimes.command_direct(id, "input", payload(InputMode::Queue), &format!("{request}-queue")).await
                }
                result => result,
            }.map_err(|error| Error(StatusCode::SERVICE_UNAVAILABLE, error.to_string()))?;
            return Ok(json!({"message_id":request,"dispatch_id":dispatch,"delivery":response}));
        }
    }
    if mode == "rework" && hub.is_local_node(Some(&target.node_id))
        && !hub.store.sessions()?.iter().any(|session| session.address == target)
    {
        if !images.is_empty() {
            return Err(Error(StatusCode::CONFLICT, "Original session is gone; image delivery requires an existing recipient".into()));
        }
        return reopen(hub, ctx, caller, &dispatch, key, message).await;
    }
    let _guard = pa_audit::REWORK_GATE.lock();
    let rounds_key = pa_dispatch::rework_key(hub, &dispatch);
    let mut rounds = hub.ext.store.state(&rounds_key)?.unwrap_or_else(|| json!({}));
    let round = rounds["rework_round"].as_u64().unwrap_or_default();
    let previous = rounds["steer"].get(key).cloned();
    if mode == "rework" && previous.is_none() && round >= pa_dispatch::MAX_REWORK_ROUNDS {
        pa_dispatch::escalate_rework_limit(hub, &dispatch)?;
        return Ok(json!({"needs_user":true,"dispatch_id":dispatch}));
    }
    let reply = hub.store.reply_to(&dispatch)?;
    let reply_id = reply.filter(|row| row.source == target && row.target == assignment.source).map(|row| row.id);
    let sent = hub.send_with_images(&caller.session_id, SendRequest {
        target, relation: None, source: None, content: message.into(),
        title: Some("PA 在途指导".into()), idempotency_key: key.into(),
        in_reply_to: if mode == "rework" { reply_id } else { None },
        interrupt: mode == "steer", ttl_seconds: 86400,
    }, images, false, false)?;
    if mode == "rework" && previous.is_none() {
        if !rounds["steer"].is_object() {
            rounds["steer"] = json!({});
        }
        rounds["steer"][key] = json!(sent.id);
        rounds["rework_round"] = json!(round + 1);
        hub.ext.store.set_state(&rounds_key, &rounds)?;
    }
    if mode == "rework" {
        record_rework(hub, caller, &sent.target.session_id, &rounds_key, &rounds);
    }
    Ok(json!({"message_id":sent.id,"dispatch_id":dispatch,"status":sent.status}))
}

fn send_to_session(hub: &Hub, caller: &CallerCtx, args: &Value, node: &str, session: &str) -> Result<Value> {
    let invalid = || Error(StatusCode::UNPROCESSABLE_ENTITY, "Missing or unavailable steering target".into());
    let message = args["message"].as_str().filter(|text| !text.trim().is_empty() && text.len() <= 16 * 1024)
        .ok_or_else(invalid)?;
    let key = args["idempotency_key"].as_str().filter(|key| crate::messaging::model::valid_id(key))
        .ok_or_else(invalid)?;
    let mode = args["mode"].as_str().unwrap_or("steer");
    if !matches!(mode, "steer" | "followup" | "rework") || pa_proxy::risk::redline(message) {
        return Err(invalid());
    }
    let target = crate::messaging::Address { node_id: node.into(), session_id: session.into() };
    if !hub.store.sessions()?.iter().any(|row| row.address == target)
        || !pa_audit::public_pair(hub, &caller.session_id, session, None)
    {
        return Err(invalid());
    }
    let images = args["images"].as_array().cloned().unwrap_or_default();
    if images.len() > 16 || images.iter().any(|image| !crate::session_images::is_cached(image)) {
        return Err(invalid());
    }
    let sent = hub.send_with_images(&caller.session_id, SendRequest {
        target, relation: None, source: None, content: message.into(),
        title: Some("PA 在途指导".into()), idempotency_key: key.into(),
        in_reply_to: None, interrupt: mode == "steer", ttl_seconds: 86400,
    }, images, false, false)?;
    Ok(json!({"message_id":sent.id,"status":sent.status}))
}

async fn reopen(hub: &Arc<Hub>, ctx: &Arc<crate::Ctx>, caller: &CallerCtx, dispatch: &str, key: &str, message: &str) -> Result<Value> {
    let rounds_key = pa_dispatch::rework_key(hub, dispatch);
    let task_id = {
        let _guard = pa_audit::REWORK_GATE.lock();
        let mut rounds = hub.ext.store.state(&rounds_key)?.unwrap_or_else(|| json!({}));
        if let Some(result) = rounds["replacement_results"].get(key) {
            return Ok(result.clone());
        }
        let Some(task_id) = rounds["task_id"].as_str().map(str::to_owned).or_else(|| pa_dispatch::upstream_task(hub, dispatch)) else {
            return Err(Error(StatusCode::CONFLICT, "Original session is gone and has no bound task".into()));
        };
        let round = rounds["rework_round"].as_u64().unwrap_or_default();
        if rounds["replacement_keys"].get(key).is_none() {
            if round >= pa_dispatch::MAX_REWORK_ROUNDS {
                pa_dispatch::escalate_rework_limit(hub, dispatch)?;
                return Ok(json!({"needs_user":true,"dispatch_id":dispatch}));
            }
            if !rounds["replacement_keys"].is_object() {
                rounds["replacement_keys"] = json!({});
            }
            rounds["replacement_keys"][key] = json!(true);
            rounds["task_id"] = json!(task_id);
            rounds["rework_round"] = json!(round + 1);
            hub.ext.store.set_state(&rounds_key, &rounds)?;
        }
        task_id
    };
    let task = hub.ext.store.task(&task_id)?
        .filter(|task| task.status != "cancelled")
        .ok_or_else(|| Error(StatusCode::CONFLICT, "Dispatch task is unavailable".into()))?;
    let token = format!("pa-rework-{}", super::store::digest(&json!([dispatch, key]).to_string()));
    let args = json!({
        "bot_id": task.bot, "mode":"task", "board_task_id": task.id,
        "idempotency_key": token, "message": message,
    });
    let result = super::session_tools::partner_dispatch_inner(hub, ctx, caller, &args).await?;
    if let Some(new_dispatch) = result["message_id"].as_str().or(result["dispatch_id"].as_str()).or(result["id"].as_str()) {
        let _guard = pa_audit::REWORK_GATE.lock();
        hub.ext.store.set_state(&format!("pa-rework-alias:{new_dispatch}"), &json!(rounds_key))?;
        let mut rounds = hub.ext.store.state(&rounds_key)?.unwrap_or_default();
        if !rounds["replacement_results"].is_object() {
            rounds["replacement_results"] = json!({});
        }
        rounds["replacement_results"][key] = result.clone();
        hub.ext.store.set_state(&rounds_key, &rounds)?;
        if let Some(assignment) = hub.store.get(new_dispatch)? {
            record_rework(hub, caller, &assignment.target.session_id, &rounds_key, &rounds);
        }
    }
    Ok(result)
}

fn record_rework(hub: &Hub, caller: &CallerCtx, partner: &str, task: &str, rounds: &Value) {
    if let Err(error) = pa_local::experience::delivery_experience(
        hub, &[&caller.session_id, partner], task, "return", rounds, "",
    ) {
        tracing::warn!(reason = %error.1, "PA rework could not update SOP");
    }
}

pub(super) fn tool() -> Value {
    json!({
            "name":"pa_partner_steer","description":"Queue a follow-up or interrupt an existing PA dispatch to steer its partner. Rework is limited to three rounds.",
            "inputSchema":{"type":"object","properties":{
                "task_id":{"type":"string"},"dispatch_id":{"type":"string"},"session_id":{"type":"string"},
                "message":{"type":"string"},"mode":{"enum":["steer","rework","followup"]},
                "idempotency_key":{"type":"string"},"images":{"type":"array","items":{"type":"object"}}
            },"required":["message","idempotency_key"]}
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messaging::{model::RegisterRequest, Address, Config};

    #[tokio::test]
    async fn pa_partner_steer_rework_has_three_round_circuit_breaker() {
        let tmp = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "steer".into());
        let hub = Hub::open(
            Config { node_id: "steer".into(), database: tmp.path().join("db"), peers: vec![] },
            &ctx,
        ).unwrap();
        crate::messaging::pa_home::ensure_pa_home(&hub).unwrap();
        for session in ["owner", "partner"] {
            hub.store.register(RegisterRequest {
                session_id: session.into(), runtime: "dsh".into(), title: session.into(), owner_token: None,
            }).unwrap();
        }
        let assignment = hub.send_with_lineage("owner", SendRequest {
            target: Address { node_id: "steer".into(), session_id: "partner".into() },
            relation: Some(super::super::session_tools::RELATION_PA_TASK.into()), source: None,
            content: "Inspect results".into(), title: None, idempotency_key: "assignment".into(),
            in_reply_to: None, interrupt: false, ttl_seconds: 86400,
        }, Vec::new(), false, false, vec!["pa".into()], Some(0)).unwrap();
        let caller = CallerCtx {
            session_id: "owner".into(), runtime: "dsh".into(), runtime_id: None, cwd: None,
            backend_key: None, permission_mode: None,
        };
        let forward = |mode, key: &str| {
            let args = json!({"dispatch_id":assignment.id,"message":"Add a regression test",
                "mode":mode,"idempotency_key":key});
            let hub = &hub;
            let ctx = &ctx;
            let caller = &caller;
            async move { send(hub, ctx, caller, &args).await.unwrap() }
        };
        assert!(forward("steer", "steer-0").await["message_id"].is_string());
        let task = super::super::tasks::upsert(&hub, super::super::tasks::Input {
            bot: Some("bot_partner".into()),
            remote_partner: true,
            title: Some("Inspect results".into()),
            payload: Some(json!({"pa_dispatch":{"dispatch_id":assignment.id}})),
            ..Default::default()
        }).unwrap();
        pa_local::record_contact(&hub, &ctx, kode_relay_protocol::PaPartnerContact {
            dispatch_id: assignment.id.clone(),
            bot_id: task.bot.clone(),
            bot_name: "Partner".into(),
            device_id: "steer".into(),
            mode: "task".into(),
            summary: task.title.clone(),
            status: "in_progress".into(),
            target_session_id: None,
            target_session_uuid: None,
            messaging_session_id: Some("partner".into()),
            updated_at_ms: 0,
        }).unwrap();
        hub.store.register(RegisterRequest {
            session_id: "new-owner".into(), runtime: "dsh".into(),
            title: "PA reopened".into(), owner_token: None,
        }).unwrap();
        let mut reopened_pa = caller.clone();
        reopened_pa.session_id = "new-owner".into();
        for (index, (field, id)) in [
            ("task_id", task.id.clone()),
            ("task_id", super::super::tasks::short_id(&task.id)),
            ("dispatch_id", assignment.id.clone()),
            ("session_id", "partner".into()),
        ].into_iter().enumerate() {
            let mut args = json!({"message":"Check the current result","idempotency_key":format!("alias-{index}")});
            args[field] = json!(id);
            assert_eq!(send(&hub, &ctx, &reopened_pa, &args).await.unwrap()["dispatch_id"], assignment.id);
        }
        for n in 0..3 {
            let key = format!("rework-{n}");
            let first = forward("rework", &key).await;
            assert!(first["message_id"].is_string());
            assert_eq!(forward("rework", &key).await["message_id"], first["message_id"]);
        }
        assert_eq!(forward("rework", "rework-3").await["needs_user"], true);
        let revisions = super::super::proposals::revisions(&hub).unwrap();
        let reminders: Vec<_> = revisions.iter().filter(|row| row.kind == "mind_distill").collect();
        assert_eq!(reminders.len(), 1);
        assert_eq!(reminders[0].lifecycle, kode_relay_protocol::PaRevisionLifecycle::Trial);
        assert!(reminders[0].payload["SOP.md"].as_str().unwrap().contains("回归测试"));
    }
}
