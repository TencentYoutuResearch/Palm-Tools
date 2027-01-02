use super::*;

pub(in crate::messaging::ext) fn workspace_catalog(hub: &Hub) -> Vec<Value> {
    crate::messaging::workspaces::read_catalog(hub).unwrap_or_default().into_iter().map(|row| {
        json!({"id": row["id"], "title": row["title"].as_str().or_else(|| row["path"].as_str()), "path": row["path"]})
    }).collect()
}

pub(super) async fn agent_catalog(hub: &Arc<Hub>) -> Vec<Value> {
    agents::execution_catalog(hub).await
        .map(|c| {
            let names = c.names;
            let mut rows: Vec<Value> = c
                .backends
                .into_iter()
                .filter(|(_, cfg)| cfg.is_enabled())
                .map(|(key, cfg)| {
                    let name = names.get(&key).cloned().unwrap_or_else(|| key.clone());
                    json!({
                        "key": key,
                        "name": name,
                        "default_model": cfg.default_model,
                    })
                })
                .collect();
            rows.sort_by(|a, b| a["key"].as_str().cmp(&b["key"].as_str()));
            rows
        })
        .unwrap_or_default()
}

pub(super) fn bot_catalog(hub: &Hub, caller_bot: Option<&bots::Bot>, pa_catalog: bool) -> Vec<Value> {
    let Ok((_, roster)) = bots::roster(hub) else {
        return Vec::new();
    };
    let profile = pa_catalog.then(|| crate::messaging::pa_local::reflection_profile(hub)).flatten();
    let sessions = hub.ctx.upgrade().filter(|_| pa_catalog)
        .map(|ctx| crate::cloud_sync::session_snapshots(&ctx)).unwrap_or_default();
    let caller_id = caller_bot.map(|b| b.id.as_str());
    roster
        .bots
        .into_iter()
        .filter(|candidate| caller_id != Some(candidate.id.as_str()))
        .map(|candidate| {
            // Compute the PA-only portrait before any field is moved out.
            let portrait = pa_catalog.then(|| {
                let row = super::super::pa_fleet::partner_portrait(hub, &candidate, profile.as_ref(), &sessions);
                json!({
                    "persona_summary": candidate.persona.trim().chars().take(160).collect::<String>(),
                    "workspaces": row["workspaces"].as_array().unwrap().iter().map(|w| &w["path"]).collect::<Vec<_>>(),
                    "skill_details": row["skills"],
                    "connectors": row["connectors"],
                    "delegation": {
                        "enabled": row["delegation"]["enabled"],
                        "roles": row["delegation"]["roles"].as_array().unwrap().iter().map(|r| &r["id"]).collect::<Vec<_>>(),
                    },
                    "open_tasks": row["open_tasks"],
                    "main_session": row["main_session"],
                })
            });
            let mut entry = json!({
                "id": candidate.id,
                "name": candidate.name,
                "backend_key": candidate.backend_key, "reasoning_effort": candidate.reasoning_effort,
                "has_main_session": candidate.main_session.is_some(),
                "status": "available",
            });
            if let Some(main) = candidate.main_session {
                entry["main_session_id"] = json!(main.session_id);
            }
            entry["messaging_node_id"] = json!(hub.node_id());
            if let Some(tagline) = candidate.tagline {
                entry["tagline"] = json!(tagline);
            }
            if let Some(model) = candidate.model {
                entry["model"] = json!(model);
            }
            if !candidate.skills.is_empty() {
                entry["skills"] = json!(candidate
                    .skills
                    .iter()
                    .map(|skill| &skill.slug)
                    .collect::<Vec<_>>());
            }
            if let Some(portrait) = portrait {
                for (key, value) in portrait.as_object().unwrap() {
                    entry[key] = value.clone();
                }
            }
            entry
        })
        .collect()
}

pub(super) fn tool_definitions(has_bot: bool) -> Vec<Value> {
    let mut tools = vec![
        json!({"name":"kode_node_backends","description":"List available agent backends on a node.","inputSchema":{"type":"object","properties":{"node_id":{"type":"string","minLength":1}},"required":["node_id"]}}),
        json!({"name":"kode_node_sessions_list","description":"List sessions on a node.","inputSchema":{"type":"object","properties":{"node_id":{"type":"string","minLength":1}},"required":["node_id"]}}),
        json!({"name":"kode_node_session_read","description":"Read the transcript of a node session.","inputSchema":{"type":"object","properties":{"node_id":{"type":"string","minLength":1},"session_id":{"type":"string","minLength":1},"limit":{"type":"integer","minimum":0}},"required":["node_id","session_id"]}}),
        json!({"name":"kode_node_session_send","description":"Send text to a node session.","inputSchema":{"type":"object","properties":{"node_id":{"type":"string","minLength":1},"session_id":{"type":"string","minLength":1},"text":{"type":"string","minLength":1},"approval_id":{"type":"string","description":"Approved policy ticket id for step-up replay"}},"required":["node_id","session_id","text"]}}),
        json!({"name":"kode_node_session_interrupt","description":"Interrupt a node session.","inputSchema":{"type":"object","properties":{"node_id":{"type":"string","minLength":1},"session_id":{"type":"string","minLength":1}},"required":["node_id","session_id"]}}),
        json!({"name":"kode_nodes_list","description":"List local, direct, SSH and cloud nodes available for session dispatch.","inputSchema":{"type":"object","properties":{"query":{"type":"string"},"required_capabilities":{"type":"array","items":{"type":"string"}},"repo":{"type":"string"}}}}),
        json!({
            "name": "kode_sessions_create",
            "description": "Create and assign a worker session in a target project directory (TUI or DSH). Use when the user asks to delegate work or when the active session enables an automatic delegationTrigger rule in kode_sessions_list. Use role_id for a matching enabled role. Handle peer assignments and replies directly without dispatching the same work again.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": {"type": "string", "description": "Prefer 20–32 columns excluding intent. Details over 48 columns are shortened."},
                    "intent": {"type":"string","enum":["feat","bug","mr","ops","spec","audit"]},
                    "node_id": {"type":"string","description":"Optional target node ID or display name from kode_nodes_list for cross-device session dispatch (omit or 'local' for this machine)"},
                    "task": {"type": "string", "description": "Clear assignment, context, acceptance criteria, and expected deliverable"},
                    "idempotency_key": {"type": "string", "description": "Unique key for safe retry without spawning duplicate sessions"},
                    "workspace": {"type": "string", "description": "Target workspace id, title, or directory path (call kode_sessions_list with view=catalog to inspect workspaces)"},
                    "cwd": {"type": "string", "description": "Explicit working directory path if not using workspace"},
                    "role_id": {"type":"string","description":"Enabled delegation role ID from kode_sessions_list. Select by responsibility. Omit bot_id, agent, model, and reasoning_effort when using a role."},
                    "bot_id": {"type":"string","description":"Target partner (bot) ID from kode_sessions_list(view='catalog') to delegate directly without a role_id. Omit role_id, agent, model, and reasoning_effort when using bot_id."},
                    "bot_session_mode": {"type":"string","enum":["child","main"],"description":"Delivery mode for partner targets: 'child' (default, isolated child session under the partner) or 'main' (queue to the partner's main session)."},
                    "delegation_chain": {"type":"array","items":{"type":"string"},"description":"Optional propagated partner delegation chain for cycle detection."},
                    "agent": {"type": "string", "description": "Agent backend key or display name (defaults to caller/bot backend)"},
                    "model": {"type": "string", "description": "Optional model override"},
                    "reasoning_effort": {"type":"string","description":"Optional supported reasoning effort for the selected model"},
                    "permission_mode": {"type": "string", "enum": ["plan", "default", "acceptEdits", "bypassPermissions"]},
                    "task_id": {"type": "string", "description": "If the bot task board is available, pass the 10-character short_id as task_id to bind the worker. Full task IDs are also accepted."},
                    "approval_id": {"type": "string", "description": "Approved policy ticket id for step-up replay"},
                    "runtime": {"type": "string", "enum": ["tui", "dsh"], "description": "Target runtime surface: 'tui' for native Kode terminal tab or 'dsh' for structured chat view (defaults to caller's active runtime)"},
                    "worktree": {
                        "description": "Run the new session in its own Kode-managed git worktree of the target repository (true, or options). The worktree is locked to the session and tracked until merged back and cleaned up.",
                        "oneOf": [
                            {"type": "boolean"},
                            {
                                "type": "object",
                                "properties": {
                                    "branch": {"type": "string", "description": "Branch to create or check out (default kode/<purpose>-<id>)"},
                                    "base_branch": {"type": "string", "description": "Branch or ref to start from and merge back into (default: the primary checkout's branch)"},
                                    "merge_policy": {"type": "string", "enum": ["sync_primary", "mr_only"]},
                                    "purpose": {"type": "string"},
                                    "parent": {"type": "string", "enum": ["current", "none"], "description": "Parent checkout for lineage: 'current' (default: the caller's managed worktree, else the primary checkout) or 'none' (no parent)"}
                                },
                                "additionalProperties": false
                            }
                        ]
                    }
                },
                "required": ["title", "task", "idempotency_key"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "kode_worktrees_list",
            "description": "List git worktrees of the caller's repository (or an explicit repo path) with their lifecycle, checkpoint and removal state.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "repo": {"type": "string", "description": "Absolute repository directory (defaults to the caller's cwd)"}
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "kode_worktree_show",
            "description": "Show one worktree's lifecycle, merge evidence, dirty state, children, comment/status and removal intent. Use `kode_worktrees_list` first to pick a path.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "worktree": {"type": "string", "description": "'current' (default) or an absolute worktree path"},
                    "repo": {"type": "string", "description": "Absolute repository directory (defaults to the caller's cwd)"}
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "kode_worktree_set",
            "description": "Write a checkpoint comment/status (and optionally reparent) on a worktree. Read before writing (kode_worktree_show) and preserve still-valid human-written content: only supplied fields change.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "worktree": {"type": "string", "description": "'current' (default) or an absolute worktree path"},
                    "comment": {"type": "string", "maxLength": 500, "description": "Single-line checkpoint note"},
                    "status": {"type": "string", "enum": ["todo", "in_progress", "in_review", "done"]}
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "kode_worktree_cleanup",
            "description": "Clean up one worktree (or the cleanable set) through the Kode lifecycle. confirm_discard is destructive and only allowed with a single worktree.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "worktree": {"type": "string", "description": "Absolute worktree path; omit to clean the cleanable set"},
                    "repo": {"type": "string", "description": "Absolute repository directory (defaults to the caller's cwd)"},
                    "confirm_discard": {"type": "boolean", "description": "Discard uncommitted/unpushed work in that one worktree"},
                    "discard_ignored": {"type": "boolean"},
                    "include_descendants": {"type": "boolean", "description": "Remove children before their parent"},
                    "prune_only": {"type": "boolean"}
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "kode_progress_snapshot",
            "description": "Read a cross-session progress snapshot: recently active sessions and their conclusions, sessions waiting for input, recent Git commits across workspaces, and open bot tasks. When reporting to the user, refer to tasks by their title/content instead of raw task-... IDs.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "since_hours": {"type": "number", "minimum": 0.25, "maximum": 336, "description": "Lookback window in hours (default 24, max 336)"},
                    "hours": {"type": "number", "minimum": 0.25, "maximum": 336, "description": "Alias for since_hours"},
                    "workspace": {"type": "string", "description": "Optional folder path filter"}
                },
                "additionalProperties": false
            }
        }),
    ];

    if has_bot {
        tools.extend([
            json!({
                "name": "bot_tasks_list",
                "description": "List tasks on your bot task board with their status, linked conversation, and 10-character short_id to copy into task_id for tool calls. When talking to the user, refer to tasks by their title/content instead of raw task-... IDs.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "include_closed": {"type": "boolean", "description": "Also list tasks finished or cancelled in the last 7 days."},
                        "status": {"type": "string", "enum": ["planned", "in_progress", "waiting", "needs_user", "done", "cancelled"]}
                    },
                    "additionalProperties": false
                }
            }),
            json!({
                "name": "bot_proposal_create",
                "description": "Submit an evidence-backed partner proposal for review. Include dated or verifiable references; deduplication and attention limits apply.",
                "inputSchema": {
                    "type": "object",
                    "required": ["title", "proposal"],
                    "properties": {
                        "title": {"type": "string"},
                        "proposal": {"type": "object", "required": ["category","evidence","impact","plan","risk","cost","dedup_key"], "properties": {
                            "category": {"type": "string"},
                            "evidence": {"type": "array", "items": {"type":"object","required":["kind","ref","summary"],"properties":{"kind":{"type":"string"},"ref":{"type":"string"},"summary":{"type":"string"}}}},
                            "impact": {"type": "string"},
                            "plan": {"type":"array","items":{"type":"object","required":["title"],"properties":{"title":{"type":"string"},"detail":{"type":"string"}}}},
                            "risk": {"enum":["low","medium","high"]},
                            "cost": {"type":"object","required":["tokens_est","duration_min","needs_worktree"],"properties":{"tokens_est":{"type":"integer"},"duration_min":{"type":"integer"},"needs_worktree":{"type":"boolean"}}},
                            "dedup_key":{"type":"string"},
                            "cooldown_ms":{"type":"integer"},
                            "config":{"type":"array","items":{"type":"object"}},
                            "config_mode":{"enum":["merge","replace"]}
                        }}
                    }
                }
            }),
            json!({
                "name": "bot_task_update",
                "description": "Create or update a board task and return its 10-character short_id to pass as task_id to kode_sessions_create (when talking to the user, refer to tasks by title/content rather than raw task-... IDs). Give a reason for waiting or needs_user. Before moving tested code to needs_user for manual review, run git push and gh pr create --draft --base main (or reuse the existing PR), then record its URL in the task and worktree checkpoint. Use link_session to bind an existing conversation.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "task_id": {"type": "string", "description": "Existing task short_id (10 characters) or full task ID; omit to add a new task."},
                        "id": {"type": "string", "description": "Alias for task_id"},
                        "title": {"type": "string", "description": "Short task title (required for a new task)."},
                        "detail": {"type": "string"},
                        "status": {"type": "string", "enum": ["planned", "in_progress", "waiting", "needs_user", "done", "cancelled"]},
                        "reason": {"type": "string", "description": "Why it waits or needs the user."},
                        "due": {"type": "string", "description": "Due date YYYY-MM-DD or ISO time; 'none' clears it."},
                        "due_hours": {"type": "number", "minimum": 0},
                        "link_session": {"type": "string", "description": "Session id of the conversation doing this task."},
                        "link_node_id": {"type": "string", "description": "Node id when link_session lives on another device."},
                        "depends_on": {"type": "array", "items": {"type": "string"}, "description": "Existing task short IDs or full task IDs that must be done first (DAG; cycles rejected)."},
                        "trace_id": {"type": "string", "description": "Inherit an existing end-to-end trace id."},
                        "parent_task_id": {"type": "string", "description": "Parent task short_id or full task ID."},
                        "unlink_session": {"type": "boolean"}
                    },
                    "additionalProperties": false
                }
            }),
            json!({
                "name": "bot_workspaces_propose",
                "description": "Request human approval to add, remove, or set associated workspaces. An approved add can clone a Git repository and register it as a global workspace.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["add", "remove", "set"]},
                        "workspaces": {"type": "array", "items": {"type": "string"}, "maxItems": 32},
                        "git_url": {"type": "string", "description": "Remote Git URL to clone after approval, for a single add destination"},
                        "name": {"type": "string", "description": "Global workspace display name"},
                        "register_workspace": {"type": "boolean", "default": true},
                        "reason": {"type": "string"}
                    },
                    "required": ["action", "workspaces"],
                    "additionalProperties": false
                }
            }),
            super::super::pa_proxy::ask_tool(),
            json!({
                "name": "bot_plan_propose",
                "description": "Propose a multi-step plan for the user to approve before you dispatch work. When approved, Kode creates one task per step and tells you to start (refer to plans and steps by title/content when talking to the user, not raw task-... IDs).",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "title": {"type": "string"},
                        "summary": {"type": "string"},
                        "steps": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 20,
                            "items": {
                                "type": "object",
                                "properties": {
                                    "title": {"type": "string"},
                                    "detail": {"type": "string"},
                                    "depends_on": {"type": "array", "items": {"type": "string"}, "description": "Task ids this step waits for; approval creates the DAG."}
                                },
                                "required": ["title"],
                                "additionalProperties": false
                            }
                        }
                    },
                    "required": ["title", "steps"],
                    "additionalProperties": false
                }
            }),
            json!({
                "name": "bot_schedules_list",
                "description": "List your scheduled routines (time-triggered runs such as a daily standup).",
                "inputSchema": {"type": "object", "properties": {}, "additionalProperties": false}
            }),
            json!({
                "name": "bot_schedule_upsert",
                "description": "Create or change one of your scheduled routines. cron is five fields in local time: minute hour day month weekday (e.g. '0 9 * * 1-5').",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "evolution": {"type":"boolean","description":"Apply proposal-budget prefilter before starting this scheduled inspection."},
                        "schedule_id": {"type": "string", "description": "Existing routine to change; omit to create."},
                        "id": {"type": "string", "description": "Alias for schedule_id"},
                        "name": {"type": "string"},
                        "cron": {"type": "string", "description": "5-field local-time cron expression, e.g. '0 9 * * 1-5'"},
                        "instructions": {"type": "string", "description": "What to do each time, e.g. call kode_progress_snapshot and write a standup."},
                        "do": {"type": "string", "description": "Alias for instructions"},
                        "permission": {"type": "string", "enum": ["plan", "default", "acceptEdits"]},
                        "notify": {"type": "string", "enum": ["always", "attention", "never"]},
                        "workspace": {"type": "string"},
                        "wecom_chat_id": {"type": "string", "description": "Also post each report to this WeCom chat."},
                        "post_to_wecom": {"type": "string", "description": "Alias for wecom_chat_id"},
                        "enabled": {"type": "boolean"}
                    },
                    "required": ["name", "cron"],
                    "additionalProperties": false
                }
            }),
            json!({
                "name": "bot_schedule_delete",
                "description": "Delete one of your scheduled routines.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "schedule_id": {"type": "string"},
                        "id": {"type": "string"}
                    },
                    "additionalProperties": false
                }
            }),
        ]);
    }

    tools.extend(super::super::orchestration_tools::definitions(has_bot));
    tools
}

pub(super) fn pa_task_update_tool() -> Value {
    json!({
        "name":"pa_task_update",
        "description":"Close or cancel an existing partner task on the owner's instruction.",
        "inputSchema":{"type":"object","properties":{
            "bot_id":{"type":"string"}, "task_id":{"type":"string"},
            "status":{"enum":["done","cancelled"]}, "reason":{"type":"string"}
        },"required":["bot_id","task_id","status","reason"]}
    })
}

pub(super) fn extend_pa_board_tools(tools: &mut Vec<Value>) {
    for name in ["bot_tasks_list", "bot_task_update", "kode_dispatch_task", "kode_handoff"] {
        if !tools.iter().any(|tool| tool["name"] == name) {
            tools.extend(tool_definitions(true).into_iter().filter(|tool| tool["name"] == name));
        }
        if let Some(tool) = tools.iter_mut().find(|tool| tool["name"] == name) {
            if name == "kode_dispatch_task" {
                tool["description"] = json!("Deliver an existing board task to its partner's main session.");
                tool["inputSchema"]["required"] = json!(["task_id"]);
                tool["inputSchema"]["properties"]["cwd"] = json!({"type":"string"});
                tool["inputSchema"]["properties"]["worktree"] = json!({"type":["boolean","object"]});
            } else {
                tool["inputSchema"]["properties"]["bot_id"] = json!({"type":"string"});
            }
            if name == "bot_tasks_list" {
                tool["inputSchema"]["properties"]["all_bots"] = json!({"type":"boolean"});
            }
        }
    }
}
