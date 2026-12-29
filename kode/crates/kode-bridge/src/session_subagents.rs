//! Subagents and system reports inside semantic events.
//!
//! Children an Agent runs in its own process (Claude Code / tclaude / Cursor
//! `Task` and `Agent` tools, `<task-notification>` completions) have no
//! session of their own. Their start is annotated as `subagent` on the
//! `tool_use` payload, and [`from_history`] folds a session's events into the
//! standard record every client renders:
//! `{id, title, status, kind, model, started_at, updated_at, prompt, output}`
//! with `status` one of `working`, `completed`, `failed`, `waiting`.
//!
//! Text Kode itself typed into a conversation (watch results, task board
//! updates, child conclusions) is annotated as `report` on the user message so
//! clients fold it instead of drawing a human bubble.
//!
//! Annotations are additive, like `session_relay`: existing fields are never
//! changed.

use serde_json::{json, Map, Value};

use crate::EventEnvelope;

const PROMPT_CAP: usize = 4 * 1024;
const OUTPUT_CAP: usize = 8 * 1024;
const MAX_RECORDS: usize = 64;

/// Whether a tool starts an in-process subagent.
pub(crate) fn is_subagent_tool(name: &str) -> bool {
    matches!(name.rsplit("__").next().unwrap_or(name), "Task" | "Agent" | "task" | "agent" | "invoke_subagent")
}

/// `subagent` for a `Task` / `Agent` call, from its input.
pub(crate) fn tool(name: &str, input: &Value) -> Option<Value> {
    if !is_subagent_tool(name) {
        return None;
    }
    let text = |key: &str| input[key].as_str().map(str::trim).filter(|s| !s.is_empty());
    let prompt = text("prompt");
    let title = text("description")
        .or_else(|| text("name"))
        .or_else(|| prompt.and_then(|p| p.lines().next()))
        .unwrap_or("Subagent");
    let mut out = Map::new();
    out.insert("title".into(), json!(cap(title, 200)));
    out.insert("kind".into(), json!(text("subagent_type").unwrap_or("agent")));
    if let Some(model) = text("model") {
        out.insert("model".into(), json!(model));
    }
    if let Some(prompt) = prompt {
        out.insert("prompt".into(), json!(cap(prompt, PROMPT_CAP)));
    }
    Some(Value::Object(out))
}

/// Insert `subagent` into a `tool_use` payload when the tool starts one.
pub(crate) fn attach_tool(payload: &mut Value, name: &str, input: &Value) {
    if let (Some(subagent), Some(payload)) = (tool(name, input), payload.as_object_mut()) {
        payload.insert("subagent".into(), subagent);
    }
}

fn tag<'a>(body: &'a str, key: &str) -> Option<&'a str> {
    let open = format!("<{key}>");
    let close = format!("</{key}>");
    let start = body.find(&open)? + open.len();
    let end = body[start..].find(&close)? + start;
    Some(body[start..end].trim()).filter(|s| !s.is_empty())
}

/// A Claude `<task-notification>` (a background subagent finished) as an update
/// of the `tool_use` that started it.
pub(crate) fn notification(id: crate::SessionId, text: &str) -> Option<EventEnvelope> {
    let body = text.trim_start().strip_prefix("<task-notification>")?;
    let call = tag(body, "tool-use-id").or_else(|| tag(body, "task-id"))?;
    let status = match tag(body, "status").unwrap_or("completed") {
        "failed" | "error" => "failed",
        "running" => "working",
        _ => "completed",
    };
    let summary = tag(body, "summary").unwrap_or_default();
    let result = tag(body, "result").unwrap_or_default();
    let output = [summary, result].iter().filter(|s| !s.is_empty()).copied().collect::<Vec<_>>().join("\n\n");
    let mut subagent = json!({"status": status});
    if !summary.is_empty() {
        subagent["summary"] = json!(cap(summary, 200));
    }
    Some(EventEnvelope::new(
        id,
        "tool_use",
        json!({
            "id": call,
            "tool": null,
            "input_summary": null,
            "output_preview": cap(&output, OUTPUT_CAP),
            "status": if status == "failed" { "error" } else { "ok" },
            "subagent": subagent,
        }),
    ))
}

/// Attach `report` to a user message that Kode typed in on someone's behalf.
pub(crate) fn annotate_report(env: &mut EventEnvelope) {
    if env.r#type != "message" || env.payload["role"] != "user" || !env.payload["relay"].is_null() || !env.payload["report"].is_null() {
        return;
    }
    let Some(text) = env.payload["text"].as_str() else { return };
    let declared = env.payload["source_report_kind"].as_str().filter(|k| matches!(*k, "watch" | "subtask" | "system")).map(str::to_owned);
    let Some(mut report) = report(text, declared.as_deref()) else { return };
    if let Some(title) = env.payload["source_title"].as_str().filter(|t| !t.trim().is_empty()) {
        report["title"] = json!(title.trim());
    }
    if let Some(payload) = env.payload.as_object_mut() {
        payload.insert("report".into(), report);
    }
}

const INSTRUCTION_HEADS: [&str; 1] = ["你在独立会话里完成了这次关注任务，原始结论如下。请提炼核心结论"];
const INSTRUCTION_TAILS: &[&str] = &[
    "请核对：完成了就用 bot_task_update",
    "请核对结论后更新任务状态",
    "请判断任务是否完成并更新状态",
    "能直接回答的，用 kode_sessions_send",
    "能直接决定的，用 kode_node_session_respond",
    "请按顺序推进：",
    "请按用户的意见调整",
    "请按用户意见调整（task_id=",
    "请继续推进（task_id=",
    "请看看进展，能推进就推进",
    "请用 kode_sessions_send 问问进展",
    "请调整计划或告诉用户",
    "需要会话时用 kode_dispatch_task",
    "请改用可用节点或用 bot_task_update",
];

fn is_instruction_tail_boundary(body: &str, idx: usize) -> bool {
    idx == 0 || matches!(body[..idx].chars().next_back(), Some('\n' | '\r' | '。' | '；'))
}

/// `{kind, title, body[, status]}` for a Kode report: a `【关注|任务… · X】`
/// heading, a `<task-notification>`, or any text the runtime declared as one.
pub(crate) fn report(text: &str, declared: Option<&str>) -> Option<Value> {
    let trimmed = text.trim_start();
    if trimmed.starts_with("<task-notification>") {
        let status = tag(trimmed, "status").unwrap_or("completed");
        let body = [tag(trimmed, "summary"), tag(trimmed, "result")].into_iter().flatten().collect::<Vec<_>>().join("\n\n");
        return Some(json!({"kind": "subagent", "title": "Subagent 通知", "status": status, "body": cap(&body, OUTPUT_CAP)}));
    }
    let heading = trimmed
        .strip_prefix('【')
        .and_then(|rest| rest.split_once('】'))
        .filter(|(head, _)| head.contains(" · ") && !head.contains('\n'));
    let kind = match (heading, declared) {
        (Some((head, _)), _) if head.starts_with("关注") => "watch",
        (Some((head, _)), _) if head.starts_with("任务") => "subtask",
        (Some((head, _)), _)
            if head.starts_with("计划")
                || head.starts_with("你起草的消息")
                || head.starts_with("这个计划")
                || head.starts_with("用户已同意")
                || head.starts_with("用户已拒绝")
                || head.starts_with("工作区权限") =>
        {
            "system"
        }
        (_, Some(kind)) => kind,
        _ => return None,
    };
    let (title, rest) = heading.unwrap_or(("系统通知", trimmed));
    let mut body = rest.trim_start();
    for head in INSTRUCTION_HEADS {
        if body.starts_with(head) {
            body = body.split_once('\n').map_or("", |(_, rest)| rest).trim_start();
        }
    }
    let body = match INSTRUCTION_TAILS
        .iter()
        .filter_map(|tail| {
            body.rmatch_indices(tail)
                .map(|(idx, _)| idx)
                .find(|&idx| is_instruction_tail_boundary(body, idx))
        })
        .max()
    {
        Some(end) => &body[..end],
        None => body,
    };
    Some(json!({"kind": kind, "title": title.trim(), "body": cap(body.trim(), OUTPUT_CAP)}))
}

fn standard_status(tool_status: &str, output: &str) -> &'static str {
    match tool_status {
        "error" | "failed" => "failed",
        "ok" | "completed" | "done" if is_async_launch(output) => "working",
        "ok" | "completed" | "done" => "completed",
        "waiting" | "awaiting" => "waiting",
        _ => "working",
    }
}

/// A background `Agent` call returns at once; the subagent keeps running
/// until its `<task-notification>` arrives.
fn is_async_launch(output: &str) -> bool {
    output.contains("Async agent launched") || output.contains("async_launched")
}

/// Fold a session's `tool_use` events into its in-process subagents, oldest first.
pub(crate) fn from_history(events: &[EventEnvelope]) -> Vec<Value> {
    let mut order: Vec<String> = Vec::new();
    let mut records: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
    for env in events.iter().filter(|e| e.r#type == "tool_use") {
        let payload = &env.payload;
        let Some(id) = payload["id"].as_str().filter(|s| !s.is_empty()) else { continue };
        let subagent = &payload["subagent"];
        let output = payload["output_preview"].as_str().unwrap_or_default();
        let tool_status = payload["status"].as_str().unwrap_or("running");
        if !records.contains_key(id) {
            // Only a start (or a notification about one) opens a record.
            if subagent.is_null() {
                continue;
            }
            let title = subagent["title"].as_str().or_else(|| subagent["summary"].as_str()).unwrap_or("Subagent");
            records.insert(
                id.to_owned(),
                json!({"id": id, "title": title, "status": "working", "kind": subagent["kind"].as_str().unwrap_or("agent"), "started_at": env.ts, "updated_at": env.ts}),
            );
            order.push(id.to_owned());
        }
        let record = records.get_mut(id).expect("record inserted above");
        for key in ["model", "prompt"] {
            if let Some(value) = subagent[key].as_str() {
                record[key] = json!(value);
            }
        }
        if !output.trim().is_empty() && !is_async_launch(output) {
            record["output"] = json!(cap(output, OUTPUT_CAP));
        }
        let current = record["status"].as_str().unwrap_or("working").to_owned();
        let next = match subagent["status"].as_str() {
            Some(declared) => standard_status(declared, ""),
            // A replayed start never moves a settled record back to working.
            None if tool_status == "running" => current.as_str(),
            None => standard_status(tool_status, output),
        };
        record["status"] = json!(next);
        record["updated_at"] = json!(env.ts);
    }
    let start = order.len().saturating_sub(MAX_RECORDS);
    order[start..].iter().filter_map(|id| records.remove(id)).collect()
}

/// Merge history-derived subagents into `dto.subagents`; records the runtime
/// already published (by id) win.
pub(crate) fn merge(dto: &mut Value, derived: Vec<Value>) {
    if derived.is_empty() {
        return;
    }
    let mut list = dto["subagents"].as_array().cloned().unwrap_or_default();
    for record in derived {
        if !list.iter().any(|known| known["id"] == record["id"]) {
            list.push(record);
        }
    }
    dto["subagents"] = Value::Array(list);
}

/// Attach every session's subagents, derived from its live event history.
pub(crate) fn project_ctx(ctx: &crate::Ctx, snapshots: &mut [Value]) {
    for snapshot in snapshots.iter_mut() {
        let Some(id) = snapshot["dto"]["id"].as_u64().or_else(|| snapshot["local_id"].as_u64()) else { continue };
        let derived = ctx.bus.with_history(id, from_history);
        merge(&mut snapshot["dto"], derived);
    }
}

fn cap(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool_use(ts: u64, payload: Value) -> EventEnvelope {
        let mut env = EventEnvelope::new(1, "tool_use", payload);
        env.ts = ts;
        env
    }

    #[test]
    fn claude_task_calls_become_subagent_records() {
        let mut start = json!({"id": "tu_1", "tool": "Task", "status": "running"});
        attach_tool(&mut start, "Task", &json!({"description": "Trace audio", "prompt": "Find the delay", "subagent_type": "Explore", "model": "haiku"}));
        let events = vec![
            tool_use(10, start),
            tool_use(20, json!({"id": "other", "tool": "Read", "status": "running"})),
            tool_use(70, json!({"id": "tu_1", "tool": null, "output_preview": "Found it", "status": "ok"})),
        ];
        let records = from_history(&events);
        assert_eq!(records.len(), 1);
        let record = &records[0];
        assert_eq!(record["title"], "Trace audio");
        assert_eq!(record["kind"], "Explore");
        assert_eq!(record["model"], "haiku");
        assert_eq!(record["prompt"], "Find the delay");
        assert_eq!(record["status"], "completed");
        assert_eq!(record["output"], "Found it");
        assert_eq!(record["started_at"], 10);
        assert_eq!(record["updated_at"], 70);
    }

    #[test]
    fn invoke_subagent_completion_is_preserved_in_the_session_dto() {
        let mut start = json!({"id": "invoke", "status": "running"});
        attach_tool(&mut start, "invoke_subagent", &json!({"prompt": "Review the change"}));
        let events = [
            tool_use(10, start),
            tool_use(70, json!({"id": "invoke", "status": "ok", "output_preview": "Reviewed"})),
        ];
        let mut dto = json!({});
        merge(&mut dto, from_history(&events));
        assert_eq!(dto["subagents"][0]["title"], "Review the change");
        assert_eq!(dto["subagents"][0]["status"], "completed");
        assert_eq!(dto["subagents"][0]["output"], "Reviewed");
    }

    #[test]
    fn background_agents_keep_working_until_their_notification() {
        let mut start = json!({"id": "tu_bg", "tool": "Agent", "status": "running"});
        attach_tool(&mut start, "Agent", &json!({"description": "Audit", "prompt": "Audit it", "run_in_background": true}));
        let launched = tool_use(5, json!({"id": "tu_bg", "tool": null, "output_preview": "Async agent launched successfully.", "status": "ok"}));
        assert_eq!(from_history(&[tool_use(1, start.clone()), launched.clone()])[0]["status"], "working");
        let done = notification(1, "<task-notification>\n<task-id>a1</task-id>\n<tool-use-id>tu_bg</tool-use-id>\n<status>completed</status>\n<summary>Audit finished</summary>\n<result>No issues</result>\n</task-notification>").unwrap();
        let records = from_history(&[tool_use(1, start), launched, done]);
        assert_eq!(records[0]["status"], "completed");
        assert_eq!(records[0]["output"], "Audit finished\n\nNo issues");
    }

    #[test]
    fn claude_transcripts_project_task_calls_and_notifications() {
        use crate::semantic::parse_line;
        use kode_core::session::jsonl_tail::Backend;
        let start = parse_line(9, Backend::Claude, r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"tu_9","name":"Agent","input":{"description":"Audit","prompt":"Audit the diff","subagent_type":"general-purpose","run_in_background":true}}]}}"#);
        let call = start.iter().find(|e| e.r#type == "tool_use").unwrap();
        assert_eq!(call.payload["subagent"]["title"], "Audit");
        assert_eq!(call.payload["subagent"]["kind"], "general-purpose");
        let done = parse_line(9, Backend::Claude, r#"{"type":"user","message":{"role":"user","content":"<task-notification>\n<task-id>a9</task-id>\n<tool-use-id>tu_9</tool-use-id>\n<status>completed</status>\n<summary>Audit finished</summary>\n</task-notification>"}}"#);
        assert_eq!(done.len(), 1, "the notification is no chat message: {done:?}");
        assert_eq!(done[0].payload["id"], "tu_9");
        assert_eq!(done[0].payload["subagent"]["status"], "completed");
        let records = from_history(&[start.into_iter().find(|e| e.r#type == "tool_use").unwrap(), done.into_iter().next().unwrap()]);
        assert_eq!(records[0]["status"], "completed");
        assert_eq!(records[0]["output"], "Audit finished");
    }

    #[test]
    fn runtime_records_win_over_history() {
        let mut dto = json!({"subagents": [{"id": "x", "title": "native", "status": "working"}]});
        merge(&mut dto, vec![json!({"id": "x", "title": "derived"}), json!({"id": "y", "title": "new"})]);
        assert_eq!(dto["subagents"].as_array().unwrap().len(), 2);
        assert_eq!(dto["subagents"][0]["title"], "native");
    }

    #[test]
    fn kode_reports_are_annotated_without_model_instructions() {
        let mut env = EventEnvelope::new(1, "message", json!({"role": "user", "text": "【关注 · 企业微信】你在独立会话里完成了这次关注任务，原始结论如下。请提炼核心结论（无需重复派发）：\n\n已更新台账。"}));
        annotate_report(&mut env);
        assert_eq!(env.payload["report"]["kind"], "watch");
        assert_eq!(env.payload["report"]["title"], "关注 · 企业微信");
        assert_eq!(env.payload["report"]["body"], "已更新台账。");

        let mut task = EventEnvelope::new(1, "message", json!({"role": "user", "text": "【任务 · 修复】执行它的会话「A」完成了一轮，它说：\n好了\n请核对：完成了就用 bot_task_update 标为 done"}));
        annotate_report(&mut task);
        assert_eq!(task.payload["report"]["kind"], "subtask");
        assert!(!task.payload["report"]["body"].as_str().unwrap().contains("bot_task_update"));

        let mut human = EventEnvelope::new(1, "message", json!({"role": "user", "text": "【重要】请帮我看看"}));
        annotate_report(&mut human);
        assert!(human.payload["report"].is_null());

        let mut declared = EventEnvelope::new(1, "message", json!({"role": "user", "text": "plain", "source_report_kind": "system", "source_title": "Kode 通知"}));
        annotate_report(&mut declared);
        assert_eq!(declared.payload["report"]["title"], "Kode 通知");

        let cases = [
            (
                "【任务 · 发布】执行它的会话「远端会话」提交了一个计划：步骤一、步骤二\n能直接决定的，用 kode_node_session_respond（plan_response）回复它；需要用户批准的，用 bot_task_update 把任务标为 needs_user 并说明，再告诉用户（说任务标题/内容，不要直接报 task_id）。",
                "subtask",
                "任务 · 发布",
                "执行它的会话「远端会话」提交了一个计划：步骤一、步骤二",
            ),
            (
                "【任务 · 发布】已在节点 n1（direct）派发执行会话 s1，trace_id=tr1。远端进展会自动汇报。\n请核对结论后更新任务状态并向用户汇报（说任务标题/内容，不要直接报 task_id）。",
                "subtask",
                "任务 · 发布",
                "已在节点 n1（direct）派发执行会话 s1，trace_id=tr1。远端进展会自动汇报。",
            ),
            (
                "【任务 · 发布】等待前置任务完成：task-a\n请调整计划或告诉用户（说任务标题/内容，不要直接报 task_id）。",
                "subtask",
                "任务 · 发布",
                "等待前置任务完成：task-a",
            ),
            (
                "【任务 · 发布】前置任务都已完成，可以继续推进。\n需要会话时用 kode_dispatch_task 派发，完成后向用户汇报（说任务标题/内容，不要直接报 task_id）。",
                "subtask",
                "任务 · 发布",
                "前置任务都已完成，可以继续推进。",
            ),
            (
                "【任务 · 发布】派发重试已达上限（8 次），需要人工处理。\n请改用可用节点或用 bot_task_update 标为 needs_user 并告诉用户（说任务标题/内容，不要直接报 task_id）。",
                "subtask",
                "任务 · 发布",
                "派发重试已达上限（8 次），需要人工处理。",
            ),
            (
                "【任务到期 · 发布】这个任务的截止时间已到，状态还是「进行中」。请看看进展，能推进就推进；推进不了就告诉用户原因和新的预计时间（说任务标题/内容，不要直接报 task_id）。",
                "subtask",
                "任务到期 · 发布",
                "这个任务的截止时间已到，状态还是「进行中」。",
            ),
            (
                "【任务卡住 · 发布】执行它的会话已经 2 小时没有动静。请用 kode_sessions_send 问问进展或换个办法推进；需要用户的话标为 needs_user 并告诉用户（说任务标题/内容，不要直接报 task_id）。",
                "subtask",
                "任务卡住 · 发布",
                "执行它的会话已经 2 小时没有动静。",
            ),
            (
                "【用户已同意 · 确认复现】用户备注：日志已补\n任务已进入进行中。\n请继续推进（task_id=task-1）：需要别的会话做的，用 kode_sessions_create 派发并填上对应 task_id；完成后用 bot_task_update 更新状态并向用户汇报（说任务标题/内容，不要直接报 task_id）。",
                "system",
                "用户已同意 · 确认复现",
                "用户备注：日志已补\n任务已进入进行中。",
            ),
            (
                "【用户已拒绝 · 取消请求】用户备注：不需要了\n任务已取消。\n请按用户意见调整（task_id=task-2）；需要的话重新提出计划或与用户确认（说任务标题/内容，不要直接报 task_id）。",
                "system",
                "用户已拒绝 · 取消请求",
                "用户备注：不需要了\n任务已取消。",
            ),
            (
                "【计划已批准 · Ship v2】用户说：先做迁移\n任务板上已建好这些任务：\n- Write migration（task_id=task-1）\n请按顺序推进：需要别的会话做的，用 kode_sessions_create 派发并填上对应 task_id；随时用 bot_task_update 更新状态，完成后向用户汇报（说任务标题/内容，不要直接报 task_id）。",
                "system",
                "计划已批准 · Ship v2",
                "用户说：先做迁移\n任务板上已建好这些任务：\n- Write migration（task_id=task-1）",
            ),
            (
                "【你起草的消息没有发送 · 发给研发群】用户说：语气太硬\n请按用户的意见调整；需要的话重新起草或重新提出计划（说任务标题/内容，不要直接报 task_id）。",
                "system",
                "你起草的消息没有发送 · 发给研发群",
                "用户说：语气太硬",
            ),
        ];
        for (raw, expected_kind, expected_title, expected_body) in cases {
            let mut item = EventEnvelope::new(1, "message", json!({"role": "user", "text": raw}));
            annotate_report(&mut item);
            let report = &item.payload["report"];
            assert_eq!(report["kind"], expected_kind, "{raw}");
            assert_eq!(report["title"], expected_title, "{raw}");
            assert_eq!(report["body"], expected_body, "{raw}");
            let body = report["body"].as_str().unwrap();
            assert!(!body.contains("不要直接报 task_id") && !body.contains("bot_task_update") && !body.contains("kode_"), "{body}");
        }

        let regressions = [
            (
                "【用户已拒绝 · 取消请求】用户备注：若后续受阻，请调整计划或告诉用户原因。\n请看看进展，能推进就推进，不要硬做\n任务已取消。\n请按用户意见调整（task_id=task-2）；需要的话重新提出计划或与用户确认（说任务标题/内容，不要直接报 task_id）。",
                "用户备注：若后续受阻，请调整计划或告诉用户原因。\n请看看进展，能推进就推进，不要硬做\n任务已取消。",
            ),
            (
                "【任务 · 修复】执行它的会话「A」完成了一轮，它说：\n已核查文案“请调整计划或告诉用户原因”，以及旧行：\n请核对：完成了就用 bot_task_update 标为 done\n结论正常。\n请核对：完成了就用 bot_task_update 标为 done 并向用户汇报结论（说任务标题/内容，不要直接报 task_id）；没完成就继续跟进。",
                "执行它的会话「A」完成了一轮，它说：\n已核查文案“请调整计划或告诉用户原因”，以及旧行：\n请核对：完成了就用 bot_task_update 标为 done\n结论正常。",
            ),
            (
                "【任务 · 修复】会话总结：已检查文案“请调整计划或告诉用户原因”，一切正常。",
                "会话总结：已检查文案“请调整计划或告诉用户原因”，一切正常。",
            ),
        ];
        for (raw, expected_body) in regressions {
            let mut item = EventEnvelope::new(1, "message", json!({"role": "user", "text": raw}));
            annotate_report(&mut item);
            assert_eq!(item.payload["report"]["body"], expected_body, "{raw}");
            assert!(!item.payload["report"]["body"].as_str().unwrap().contains("不要直接报 task_id"), "{raw}");
        }
    }
}
