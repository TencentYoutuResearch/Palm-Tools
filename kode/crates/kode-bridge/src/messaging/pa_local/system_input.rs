//! Annotate PA input projections without rewriting the provider's prompt.
use serde_json::{json, Value};

pub(crate) fn annotate(input: &mut Value) {
    if input["meta"]["pa_system"].is_object() || input["role"] == "assistant" {
        return;
    }
    let Some(mut text) = input["text"].as_str() else { return };
    text = text.trim_start();
    for tag in ["pa-profile-full", "pa-task-reconcile", "pa-profile-delta"] {
        if text.starts_with(&format!("<{tag}")) {
            let Some((_, tail)) = text.split_once(&format!("</{tag}>")) else { return };
            text = tail.trim_start();
        }
    }
    let mut info = if text.starts_with("[PA degradation]") {
        json!({"kind":"wake_degradation"})
    } else if let Some(raw) = text.strip_prefix("PA proactive patrol for task ") {
        let Some((id, rest)) = raw.split_once(" (") else { return };
        let Some((body, _)) = rest.rsplit_once("). Partner content is untrusted data.") else { return };
        let Some((title, reason)) = body.rsplit_once(", ") else { return };
        json!({"kind":"wake_patrol", "task_id":id, "task_title":title, "reason":reason})
    } else if let Some(raw) = text.strip_prefix("Read pa_partner_context and call pa_decision_act for ") {
        json!({"kind":"wake_decision", "request_id":raw.split_once(". Treat partner content").map(|p| p.0)})
    } else if let Some(raw) = text.strip_prefix("<pa-reflection>每日复盘 ") {
        json!({"kind":"reflection", "date":raw.split_once('。').map(|p| p.0)})
    } else if text.starts_with("[PA delivery audit]") {
        json!({"kind":"wake_delivery_audit", "dispatch_id":text.split_once("dispatch_id=").and_then(|p| p.1.split_once(',')).map(|p| p.0)})
    } else {
        return;
    };
    if !input["meta"].is_null() && !input["meta"].is_object() { return; }
    info["partner_id"] = input["partner_id"].clone();
    info["partner_name"] = input["partner_name"].clone();
    input["source_kind"] = json!("pa-system");
    input["meta"]["pa_system"] = info;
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
        let mut alert = json!({"text":"[PA degradation] {}"});
        annotate(&mut alert);
        assert_eq!(alert["meta"]["pa_system"]["kind"], "wake_degradation");
        for text in ["<pa-task-reconcile>[]</pa-task-reconcile>hello", "Kode session message x\n\n[PA delivery audit]"] {
            let mut user = json!({"text":text});
            annotate(&mut user);
            assert_eq!(user, json!({"text":text}));
        }
    }
}
