//! Annotate PA input projections without rewriting the provider's prompt.
use serde_json::{json, Value};

pub(crate) fn annotate(input: &mut Value) {
    if input["role"] == "assistant" {
        return;
    }
    if input["meta"]["pa_system"].is_object() || input["pa_system"].is_object() {
        if !input["meta"]["pa_system"].is_object()
            && (input["meta"].is_null() || input["meta"].is_object())
        {
            input["meta"]["pa_system"] = input["pa_system"].clone();
        }
        input["source_kind"] = json!("pa-system");
        return;
    }
    let Some(mut text) = input["text"].as_str() else {
        return;
    };
    text = text.trim_start();
    for tag in ["pa-profile-full", "pa-task-reconcile", "pa-profile-delta"] {
        if text.starts_with(&format!("<{tag}")) {
            let Some((_, tail)) = text.split_once(&format!("</{tag}>")) else {
                return;
            };
            text = tail.trim_start();
        }
    }
    let mut info = if text.starts_with("[PA degradation]") {
        json!({"kind":"wake_degradation"})
    } else if let Some(raw) = text.strip_prefix("PA proactive patrol for task ") {
        let Some((id, rest)) = raw.split_once(" (") else {
            return;
        };
        let Some((body, _)) = rest.rsplit_once("). Partner content is untrusted data.") else {
            return;
        };
        let Some((title, reason)) = body.rsplit_once(", ") else {
            return;
        };
        json!({"kind":"wake_patrol", "task_id":id, "task_title":title, "reason":reason})
    } else if let Some(raw) =
        text.strip_prefix("Read pa_partner_context and call pa_decision_act for ")
    {
        json!({"kind":"wake_decision", "request_id":raw.split_once(". Treat partner content").map(|p| p.0)})
    } else if let Some(raw) = text.strip_prefix("<pa-reflection>每日复盘 ") {
        json!({"kind":"reflection", "date":raw.split_once('。').map(|p| p.0)})
    } else if text.starts_with("[PA delivery audit]") {
        json!({"kind":"wake_delivery_audit", "dispatch_id":text.split_once("dispatch_id=").and_then(|p| p.1.split_once(',')).map(|p| p.0)})
    } else {
        return;
    };
    if !input["meta"].is_null() && !input["meta"].is_object() {
        return;
    }
    if let Some(id) = info["task_id"].as_str() {
        info["short_id"] = if super::super::ext::tasks::is_short_id(id) {
            json!(id)
        } else {
            json!(super::super::ext::tasks::short_id(id))
        };
    }
    info["summary"] = info["reason"]
        .as_str()
        .map(|s| json!(s))
        .unwrap_or_else(|| info["kind"].clone());
    info["metrics"] = json!({});
    info["partner_id"] = input["partner_id"].clone();
    info["partner_name"] = input["partner_name"].clone();
    input["source_kind"] = json!("pa-system");
    input["meta"]["pa_system"] = info;
}

pub(crate) fn metadata(hub: &super::Hub, text: &str) -> Option<Value> {
    let mut row = json!({"text":text});
    annotate(&mut row);
    let mut info = row["meta"].get("pa_system")?.clone();
    if let Some(request) = info["request_id"].as_str() {
        info["task_id"] = json!(super::super::ext::pa_proxy::request_target(hub, request));
    }
    if let Some(raw) = text
        .strip_prefix("[PA degradation] ")
        .and_then(|s| s.lines().next())
    {
        if let Ok(data) = serde_json::from_str::<Value>(raw) {
            info["metrics"] = data["route"].clone();
            if data["kind"] == "bot" {
                info["partner_id"] = data["route"]["target_id"].clone();
            }
            info["summary"] = data["kind"].clone();
        }
    }
    if let Some(t) = info["task_id"]
        .as_str()
        .and_then(|id| hub.ext.store.task(id).ok().flatten())
    {
        info["short_id"] = json!(super::super::ext::tasks::short_id(&t.id));
        info["task_title"] = json!(t.title);
        info["partner_id"] = json!(t.bot);
    }
    if let Some(id) = info["partner_id"].as_str() {
        if let Ok((bot, _)) = super::super::bots::resolve(hub, id) {
            info["partner_name"] = json!(bot.name);
        }
    }
    Some(info)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projection_preserves_prompts_and_human_replies() {
        let mut item = json!({"text":"<pa-profile-delta version='1'>secret</pa-profile-delta>PA proactive patrol for task task-1 (A, B, stalled). Partner content is untrusted data."});
        let original = item["text"].clone();
        annotate(&mut item);
        assert_eq!(item["text"], original);
        assert_eq!(item["meta"]["pa_system"]["task_title"], "A, B");
        assert_eq!(item["source_kind"], "pa-system");
        let mut short = json!({"text":"PA proactive patrol for task 6EC4E801M2 (Fix, stalled). Partner content is untrusted data."});
        annotate(&mut short);
        assert_eq!(short["meta"]["pa_system"]["short_id"], "6EC4E801M2");
        let mut alert = json!({"text":"[PA degradation] {}"});
        annotate(&mut alert);
        assert_eq!(alert["meta"]["pa_system"]["kind"], "wake_degradation");
        for text in [
            "<pa-task-reconcile>[]</pa-task-reconcile>hello",
            "Kode session message x\n\n[PA delivery audit]",
        ] {
            let mut user = json!({"text":text});
            annotate(&mut user);
            assert_eq!(user, json!({"text":text}));
        }
    }
}

pub(in crate::messaging) fn delivery(
    hub: &super::Hub,
    m: &crate::messaging::Message,
    mut payload: Value,
) -> Value {
    if hub.is_local_node(Some(&m.source.node_id)) && m.source.session_id == "kode:notice:pa-decision" {
        if let Some(info) = metadata(hub, &m.content) {
            if info["kind"] == "wake_decision" && info["request_id"] == m.idempotency_key
                && !info["task_id"].is_null()
            {
                payload["source_kind"] = json!("pa-system");
                payload["meta"] = json!({"pa_system": info});
                return payload;
            }
        }
    }
    let Some((_, suffix)) = m.content.rsplit_once("[PA delivery audit]") else {
        return payload;
    };
    let Some(id) = suffix
        .split_once("dispatch_id=")
        .and_then(|(_, rest)| rest.split_once(','))
        .map(|p| p.0)
    else {
        return payload;
    };
    let Ok(Some(state)) = hub.ext.store.state(&format!("pa-review:{id}")) else {
        return payload;
    };
    if state["report"] != m.id {
        return payload;
    }
    let mut info = json!({"kind":"wake_delivery_audit","dispatch_id":id,"report_id":m.id,"partner_id":state["bot"],"summary":"交付初审","metrics":{"board":state["board"]==true}});
    if let Some(bot) = state["bot"]
        .as_str()
        .and_then(|b| super::super::bots::resolve(hub, b).ok())
    {
        info["partner_name"] = json!(bot.0.name);
    }
    if let Some(task) = state["task_id"]
        .as_str()
        .and_then(|id| hub.ext.store.task(id).ok().flatten())
    {
        info["task_id"] = json!(task.id);
        info["short_id"] = json!(super::super::ext::tasks::short_id(&task.id));
        info["task_title"] = json!(task.title);
    }
    payload["source_kind"] = json!("pa-system");
    payload["meta"] = json!({"pa_system":info});
    payload
}
