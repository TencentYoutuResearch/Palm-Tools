//! The mailbox already authenticated the dispatch and checked both sessions.
//! Re-read the original report for every action rather than trusting a tool argument.
use super::*;
use crate::messaging::Message;

pub(super) fn target(hub: &Hub, id: &str) -> Result<Option<TaskRecord>> {
    let Some(report_id) = id.strip_prefix("report:") else {
        return Ok(hub.ext.store.task(id)?);
    };
    let Some(report) = hub.store.get(report_id)? else {
        return Ok(None);
    };
    let Some(dispatch) = report.in_reply_to.as_deref() else {
        return Ok(None);
    };
    let Some(state) = hub.ext.store.state(&format!("pa-review:{dispatch}"))? else {
        return Ok(None);
    };
    if state["report"] != report_id
        || state["decision"] == true
        || !hub.is_local_node(Some(&report.source.node_id))
        || !pa_audit::public_pair(
            hub,
            &report.target.session_id,
            &report.source.session_id,
            state["runtime"].as_str(),
        )
    {
        return Ok(None);
    }
    let Some(assignment) = hub.store.get(dispatch)? else {
        return Ok(None);
    };
    let child = crate::messaging::pa_local::accepted_child(&assignment);
    if assignment.source != report.target || report.source.node_id != assignment.target.node_id
        || (assignment.target != report.source && child != Some(report.source.session_id.as_str()))
    {
        return Ok(None);
    }
    Ok(Some(TaskRecord {
        id: id.into(),
        bot: required(&state, "bot")?.into(),
        kind: "report".into(),
        title: assignment.title.unwrap_or_else(|| "Delivery".into()),
        detail: report
            .content
            .split_once('\n')
            .map_or("", |(_, body)| body)
            .into(),
        reason: String::new(),
        status: "done".into(),
        payload: json!({"dispatch_id":dispatch,"assignment":assignment.content,"images":report.images,
            "evidence_tail":report.content.chars().rev().take(2000).collect::<Vec<_>>().into_iter().rev().collect::<String>()}),
        session_uuid: Some(report.source.session_id),
        session_id: None,
        due: None,
        nudged: 0,
        last_activity: 0,
        created: 0,
        updated: 0,
        closed: None,
    }))
}

pub(in crate::messaging) fn ingest(hub: &Hub, reply: &mut Message) -> anyhow::Result<bool> {
    if config(hub).is_none() {
        return Ok(false);
    }
    let id = format!("report:{}", reply.id);
    let Some(t) = target(hub, &id).map_err(|e| anyhow::anyhow!("{}", e.1))? else {
        return Ok(false);
    };
    let Some(scope) = journal::public_scope(hub, &t) else {
        return Ok(false);
    };
    let Some(r) = classify(&t, scope) else {
        return Ok(false);
    };
    if pa_audit::verify(&t.detail, &t.detail).is_err() {
        // Leave the explicit delivery-audit workflow in control of incomplete reports.
        if config(hub).is_some_and(|c| c["default_autonomy_cap"] == "alter_ego") {
            return Ok(false);
        }
        // Mailbox claim owns hub.gate. Defer the reply until that lock is released.
        if let Some(h) = hub
            .ctx
            .upgrade()
            .and_then(|ctx| ctx.node_hub.lock().upgrade())
        {
            let source = reply.target.session_id.clone();
            let args = json!({"dispatch_id":reply.in_reply_to,"report_id":reply.id,"verdict":"return","evidence":"Provide exact command output, test counts or a revision."});
            tokio::task::spawn_blocking(move || {
                if let Err(e) = pa_audit::resolve_delivery(&h, &source, &args) {
                    tracing::warn!(reason=%e.1,"PA report return failed");
                }
            });
            return Ok(true);
        }
    }
    change(hub, |s| {
        s.requests.insert(id, r.clone());
        Ok(())
    })
    .map_err(|e| anyhow::anyhow!("{}", e.1))?;
    reply.content.push_str(&format!(
        "\n[PA decision] Use pa_partner_context and pa_decision_act for {}.",
        r.request_id
    ));
    Ok(false)
}
