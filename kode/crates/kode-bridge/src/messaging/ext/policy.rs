//! Graded device × workspace × action policy for bot operations.
//!
//! Rules only ever tighten: the effective permission is the weakest of the
//! bot's ceiling, the caller's request and every matching rule's ceiling.
//! Operations listed in `require_approval_ops` become a `plan` approval ticket
//! on the shared task board (`tasks::upsert` owns the single notification).
use super::tasks;
use crate::messaging::{bots::{self, Bot}, Hub};
use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct PolicyDecision {
    pub(super) effective_permission: String,
    pub(super) approval_required: bool,
    pub(super) step_up: Option<String>,
    pub(super) reason: String,
}

/// Rank in `bots::PERMISSION_MODES` (least to most permissive).
fn mode_rank(mode: &str) -> Option<usize> {
    bots::PERMISSION_MODES.iter().position(|m| *m == mode)
}

fn normalized(mode: &str) -> &str {
    if mode == "bypass" { "bypassPermissions" } else { mode }
}

/// Evaluate every rule whose `node_pattern` / `workspace_pattern` globs match.
pub(super) fn evaluate(
    bot: &Bot,
    node_id: &str,
    workspace: &str,
    op: &str,
    requested_permission: &str,
) -> Result<PolicyDecision, String> {
    let bot_rank = mode_rank(&bot.permission_ceiling)
        .ok_or_else(|| format!("伙伴权限上限 {} 无效", bot.permission_ceiling))?;
    let requested = normalized(requested_permission);
    let requested_rank = mode_rank(requested)
        .ok_or_else(|| format!("不支持的权限模式 {requested_permission}"))?;
    let mut ceiling = bot_rank.min(requested_rank);
    let mut reason = format!(
        "未命中收紧规则，按伙伴上限 {} 与请求 {} 取较弱者",
        bots::PERMISSION_MODES[bot_rank], requested
    );
    let mut approval_required = false;
    let mut step_up: Option<String> = None;
    for rule in &bot.policies {
        if !rule.applies_to(node_id, workspace) {
            continue;
        }
        if let Some(mode) = rule.permission_ceiling.as_deref() {
            let rank = mode_rank(mode).ok_or_else(|| format!("策略权限上限 {mode} 无效"))?;
            if rank < ceiling {
                ceiling = rank;
                reason = format!(
                    "分级策略在节点 {node_id} 的 {workspace} 上把权限收紧到 {mode}"
                );
            }
        }
        if rule.requires_approval(op) {
            approval_required = true;
            if step_up.is_none() {
                step_up = rule.step_up.clone();
            }
            reason.push_str(&format!("；动作 {op} 需要审批"));
        }
    }
    if approval_required && step_up.is_none() {
        step_up = Some("user_approval".into());
    }
    Ok(PolicyDecision {
        effective_permission: bots::PERMISSION_MODES[ceiling].to_owned(),
        approval_required,
        step_up,
        reason,
    })
}

/// One `kind = plan`, `status = needs_user` ticket visible on desktop, mobile
/// and WeCom. `pending_action` carries everything a reviewer needs to replay
/// the operation after approval.
pub(super) fn create_approval(
    hub: &Hub,
    bot: &Bot,
    decision: &PolicyDecision,
    op: &str,
    node_id: &str,
    workspace: &str,
    pending: Value,
) -> Result<String, String> {
    if op.is_empty() || node_id.is_empty() {
        return Err("审批单需要 op 与 node_id".into());
    }
    let mut payload = json!({
        "pending_action": {
            "op": op,
            "node_id": node_id,
            "workspace": workspace,
            "request": pending,
            "effective_permission": decision.effective_permission,
            "reason": decision.reason,
        },
        "policy": {
            "bot": bot.id,
            "approval_required": decision.approval_required,
        },
    });
    if let Some(step_up) = &decision.step_up {
        payload["step_up"] = json!(step_up);
    }
    let task = tasks::upsert(
        hub,
        tasks::Input {
            bot: Some(bot.id.clone()),
            kind: Some("plan".into()),
            title: Some(format!("需要审批：{op}").chars().take(200).collect()),
            detail: Some(
                format!(
                    "伙伴 {} 请求在节点 {} 的 {} 上执行 {}。{}",
                    bot.name, node_id, workspace, op, decision.reason
                )
                .chars()
                .take(8000)
                .collect(),
            ),
            status: Some("needs_user".into()),
            payload: Some(payload),
            ..Default::default()
        },
    )
    .map_err(|e| e.1)?;
    Ok(task.id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messaging::Config;
    use kode_protocol::DevicePolicyRule;
    use serde_json::json;
    use std::sync::Arc;

    fn rule(value: Value) -> DevicePolicyRule {
        serde_json::from_value(value).unwrap()
    }

    fn make_bot(ceiling: &str, policies: Vec<DevicePolicyRule>) -> Bot {
        let mut value = json!({"id":"kit","name":"Kit","backend_key":"claude","permission_ceiling":ceiling});
        value["policies"] = serde_json::to_value(policies).unwrap();
        serde_json::from_value(value).unwrap()
    }

    fn hub() -> (tempfile::TempDir, Arc<Hub>, Arc<crate::Ctx>) {
        let root = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(Default::default(), "policy-admin".into());
        let hub = Hub::open_with_agent_home(
            Config { node_id: "policy-test".into(), database: root.path().join("messages.sqlite"), peers: vec![] },
            &ctx,
            root.path().join("agent-home"),
        )
        .unwrap();
        hub.store
            .save_document(
                "bots",
                0,
                json!({"bots":[{"id":"kit","name":"Kit","backend_key":"claude","permission_ceiling":"default"}],"default_bot":"kit"}),
            )
            .unwrap();
        (root, hub, ctx)
    }

    #[test]
    fn no_rules_uses_the_weaker_of_bot_and_request() {
        let bot = make_bot("acceptEdits", vec![]);
        let d = evaluate(&bot, "n1", "/work/app", "sessions.create", "default").unwrap();
        assert_eq!(d.effective_permission, "default");
        assert!(!d.approval_required);
        assert!(d.step_up.is_none());
        assert!(d.reason.contains("取较弱者"));
        let d = evaluate(&bot, "n1", "/work/app", "sessions.create", "bypass").unwrap();
        assert_eq!(d.effective_permission, "acceptEdits");
        assert!(evaluate(&bot, "n1", "/work/app", "sessions.create", "sudo").is_err());
    }

    #[test]
    fn a_more_permissive_rule_is_clamped_and_a_stricter_one_wins() {
        let bot = make_bot("default", vec![rule(json!({
            "node_pattern":"*","workspace_pattern":"*","permission_ceiling":"bypassPermissions"
        }))]);
        assert_eq!(evaluate(&bot, "n1", "repo", "sessions.create", "default").unwrap().effective_permission, "default");
        let bot = make_bot("bypassPermissions", vec![rule(json!({
            "node_pattern":"*","workspace_pattern":"*","permission_ceiling":"plan"
        }))]);
        let d = evaluate(&bot, "n1", "repo", "sessions.create", "acceptEdits").unwrap();
        assert_eq!(d.effective_permission, "plan");
        assert!(d.reason.contains("收紧"));
        assert!(evaluate(&bot, "n1", "repo", "sessions.create", "root").is_err());
    }

    #[test]
    fn glob_patterns_scope_rules_to_device_and_workspace() {
        let bot = make_bot("default", vec![
            rule(json!({"node_pattern":"*.example","workspace_pattern":"repo-?","permission_ceiling":"plan"})),
            rule(json!({"node_pattern":"n1","workspace_pattern":"*","require_approval_ops":["handoff"]})),
        ]);
        let tight = evaluate(&bot, "mac.example", "repo-1", "sessions.create", "default").unwrap();
        assert_eq!(tight.effective_permission, "plan");
        let loose = evaluate(&bot, "mac.other", "repo-1", "sessions.create", "default").unwrap();
        assert_eq!(loose.effective_permission, "default");
        assert_eq!(evaluate(&bot, "mac.example", "repo-xx", "sessions.create", "default").unwrap().effective_permission, "default");
        assert_eq!(DevicePolicyRule::matches("s?-1", "sx-1"), true);
    }

    #[test]
    fn approval_required_carries_step_up_and_reason() {
        let bot = make_bot("bypassPermissions", vec![rule(json!({
            "node_pattern":"device-*","workspace_pattern":"/work/*",
            "permission_ceiling":"acceptEdits","require_approval_ops":["handoff","sessions.create"],"step_up":"palmx"
        }))]);
        let d = evaluate(&bot, "device-a", "/work/app", "handoff", "bypassPermissions").unwrap();
        assert_eq!(d.effective_permission, "acceptEdits");
        assert!(d.approval_required);
        assert_eq!(d.step_up.as_deref(), Some("palmx"));
        assert!(d.reason.contains("handoff"));
        let d = evaluate(&bot, "device-a", "/work/app", "sessions.read", "bypassPermissions").unwrap();
        assert!(!d.approval_required);
        let bot = make_bot("default", vec![rule(json!({"require_approval_ops":["handoff"]}))]);
        assert_eq!(evaluate(&bot, "n", "w", "handoff", "default").unwrap().step_up.as_deref(), Some("user_approval"));
    }

    #[tokio::test]
    async fn approval_ticket_payload_is_replayable() {
        let (_root, hub, _ctx) = hub();
        let bot = make_bot("default", vec![]);
        let decision = evaluate(&bot, "node-1", "/work/app", "handoff", "default").unwrap();
        let id = create_approval(&hub, &bot, &decision, "handoff", "node-1", "/work/app", json!({"target":"dsh"})).unwrap();
        let task = hub.ext.store.task(&id).unwrap().unwrap();
        assert_eq!(task.kind, "plan");
        assert_eq!(task.status, "needs_user");
        assert_eq!(task.bot, "kit");
        let pending = &task.payload["pending_action"];
        assert_eq!(pending["op"], "handoff");
        assert_eq!(pending["node_id"], "node-1");
        assert_eq!(pending["workspace"], "/work/app");
        assert_eq!(pending["request"]["target"], "dsh");
        assert_eq!(pending["effective_permission"], "default");
        assert_eq!(task.payload["policy"]["bot"], "kit");
        assert!(task.payload.get("step_up").is_none());

        let gated = evaluate(
            &make_bot("default", vec![rule(json!({"require_approval_ops":["handoff"],"step_up":"palmx"}))]),
            "node-1", "/work/app", "handoff", "default",
        ).unwrap();
        let second = create_approval(&hub, &bot, &gated, "handoff", "node-1", "/work/app", json!({})).unwrap();
        let task = hub.ext.store.task(&second).unwrap().unwrap();
        assert_eq!(task.payload["step_up"], "palmx");
        assert!(create_approval(&hub, &bot, &gated, "", "node-1", "/work/app", json!({})).is_err());
    }
}
