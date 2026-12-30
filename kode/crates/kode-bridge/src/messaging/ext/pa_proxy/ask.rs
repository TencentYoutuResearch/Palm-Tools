use super::*;
pub(in crate::messaging::ext) fn ask_tool() -> Value {
    json!({"name":"bot_ask_decision","description":"Ask for one decision. Recommend an exact option label. Wait for a reply before proceeding.","inputSchema":{"type":"object","additionalProperties":false,"required":["question","options","recommended_option","risk","reversible","affected_files","context_summary"],"properties":{
        "question":{"type":"string"},"task_id":{"type":"string"},"context_summary":{"type":"string"},
        "options":{"type":"array","minItems":1,"maxItems":3,"items":{"type":"object","required":["label"],"properties":{"label":{"type":"string"},"detail":{"type":"string"}}}},
        "recommended_option":{"type":"string"},"risk":{"enum":["low","medium","high"]},"reversible":{"type":"boolean"},"affected_files":{"type":"array","items":{"type":"string"}}
    }}})
}
pub(in crate::messaging::ext) fn ask(
    hub: &Hub,
    bot: &str,
    source: &str,
    cwd: Option<&str>,
    a: &Value,
) -> Result<Value> {
    let question = required(a, "question")?;
    let reason = required(a, "context_summary")?;
    let recommended = required(a, "recommended_option")?;
    let options = a["options"]
        .as_array()
        .filter(|v| (1..=3).contains(&v.len()))
        .ok_or_else(|| invalid("options"))?;
    let mut labels = std::collections::BTreeSet::new();
    for option in options {
        let label = required(option, "label")?;
        if !labels.insert(label)
            || label != option["label"]
            || option.get("detail").is_some_and(|d| !d.is_string())
        {
            return Err(invalid("option"));
        }
    }
    if !labels.contains(recommended)
        || !matches!(required(a, "risk")?, "low" | "medium" | "high")
        || !a["reversible"].is_boolean()
        || !a["affected_files"]
            .as_array()
            .is_some_and(|f| f.iter().all(Value::is_string))
        || question.lines().count() != 1
    {
        return Err(invalid("decision"));
    }
    let id = a
        .get("task_id")
        .map(|_| required(a, "task_id").map(str::to_owned))
        .transpose()?;
    let mut payload = if let Some(id) = &id {
        hub.ext
            .store
            .task(id)?
            .filter(|t| {
                t.bot == bot
                    && t.kind == "task"
                    && t.closed.is_none()
                    && t.payload.get("workspace_access").is_none()
                    && t.payload.get("pending_action").is_none()
            })
            .ok_or_else(|| invalid("task"))?
            .payload
    } else {
        json!({})
    };
    payload["source_session_id"] = json!(source);
    payload["source_workspace"] = json!(cwd);
    payload["decision"] = a.clone();
    let t = tasks::upsert(
        hub,
        tasks::Input {
            id,
            bot: Some(bot.into()),
            kind: Some("task".into()),
            title: Some(question.into()),
            status: Some("needs_user".into()),
            reason: Some(reason.into()),
            payload: Some(payload),
            ..Default::default()
        },
    )?;
    Ok(json!({"task_id":t.id,"status":t.status}))
}
