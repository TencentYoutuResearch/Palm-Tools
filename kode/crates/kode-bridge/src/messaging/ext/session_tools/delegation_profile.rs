use super::*;

pub(super) use bots::{DelegationBoardScope, DelegationOnAsk, DelegationTargetScope};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SessionDelegationProfile {
    pub(super) target_scope: DelegationTargetScope,
    pub(super) board_scope: DelegationBoardScope,
    pub(super) auto_trigger_editable: bool,
    pub(super) on_ask: DelegationOnAsk,
    #[serde(skip)]
    pub(super) pa: bool,
    #[serde(skip)]
    pub(super) child: bool,
}

impl SessionDelegationProfile {
    pub(super) fn resolve(
        hub: &Hub,
        ctx: &crate::Ctx,
        caller: &CallerCtx,
        bot: Option<&bots::Bot>,
    ) -> Self {
        let pa = is_pa(ctx, caller);
        let partner_main = !pa && is_partner_main(hub, ctx, &caller.session_id, caller.runtime_id);
        let child = !pa && !partner_main && is_child_session(hub, ctx, caller);
        let config = bot
            .and_then(|bot| bot.delegation.as_ref())
            .and_then(|delegation| delegation.capabilities.as_ref());
        Self::configured(pa, partner_main, child, config)
    }

    fn configured(
        pa: bool,
        partner_main: bool,
        child: bool,
        config: Option<&bots::DelegationCapabilityConfig>,
    ) -> Self {
        let mut profile = Self {
            target_scope: if pa {
                DelegationTargetScope::PartnersOnly
            } else if partner_main {
                DelegationTargetScope::RolesOnly
            } else {
                DelegationTargetScope::Any
            },
            board_scope: if pa {
                DelegationBoardScope::GlobalFleet
            } else {
                DelegationBoardScope::SelfBoard
            },
            auto_trigger_editable: !pa,
            on_ask: if child {
                DelegationOnAsk::FailFast
            } else {
                DelegationOnAsk::Interactive
            },
            pa,
            child,
        };
        if let Some(config) = config.filter(|_| !pa) {
            profile.target_scope = config.target_scope.unwrap_or(profile.target_scope);
            profile.board_scope = config.board_scope.unwrap_or(profile.board_scope);
            profile.auto_trigger_editable = config
                .auto_trigger_editable
                .unwrap_or(profile.auto_trigger_editable);
            profile.on_ask = config
                .on_ask
                .filter(|policy| !child || *policy != DelegationOnAsk::Interactive)
                .unwrap_or(profile.on_ask);
        }
        profile
    }

    pub(super) fn validate_target(&self, args: &Value) -> Result<()> {
        match self.target_scope {
            DelegationTargetScope::PartnersOnly => require_pa_partner(args),
            DelegationTargetScope::RolesOnly
                if args["bot_id"].is_string()
                    || !args["role_id"].as_str().is_some_and(valid_id) =>
            {
                Err(forbidden(
                    "This session delegates through an enabled role. Supply role_id.",
                ))
            }
            _ => Ok(()),
        }
    }
}

fn is_child_session(hub: &Hub, bridge_ctx: &crate::Ctx, caller: &CallerCtx) -> bool {
    if hub.memory.lock().clone().is_some_and(|memory| {
        crate::messaging::memory_routing::Routing::new(hub, &memory.root)
            .is_child(&caller.session_id)
    }) {
        return true;
    }
    let mut keys = vec![caller.session_id.clone()];
    if let Some(id) = caller.runtime_id {
        keys.push(id.to_string());
        keys.push(format!("kode:runtime:gui:{id}"));
        if let Some(dto) = bridge_ctx.runtimes.snapshot(id) {
            if matches!(
                dto["bot_kind"].as_str(),
                Some("subtask" | "helper" | "watch")
            ) {
                return true;
            }
            for field in ["runtime_session_id", "session_uuid", "native_thread_id"] {
                if let Some(v) = dto[field].as_str().filter(|s| !s.is_empty()) {
                    if !keys.iter().any(|existing| existing == v) {
                        keys.push(v.to_owned());
                    }
                }
            }
        }
        if matches!(hub.ext.store.run_by_session(id), Ok(Some(_))) {
            return true;
        }
    }
    let Ok(tree) = hub.store.document(crate::messaging::session_tree::DOCUMENT) else {
        return false;
    };
    let Some(links) = tree["value"]["links"].as_object() else {
        return false;
    };
    keys.iter().any(|key| {
        let link = links
            .get(key)
            .filter(|row| row["child_node_id"].is_null())
            .or_else(|| {
                let id = key
                    .strip_prefix("kode:runtime:gui:")
                    .unwrap_or(key)
                    .parse::<u64>()
                    .ok()?;
                links.values().find(|row| {
                    row["child_node_id"].is_null() && row["child_id"].as_u64() == Some(id)
                })
            });
        link.and_then(|row| row["parent"].as_str())
            .map(str::trim)
            .is_some_and(|parent| {
                !parent.is_empty() && !keys.iter().any(|existing| existing == parent)
            })
    })
}

pub(super) fn escalate_ask(
    hub: &Hub,
    caller: &CallerCtx,
    bot: Option<&bots::Bot>,
    args: &Value,
) -> Result<Value> {
    let bot = bot.ok_or_else(|| forbidden("Partner session required"))?;
    let reason = args["reason"]
        .as_str()
        .unwrap_or("Background operation needs approval")
        .chars()
        .take(500)
        .collect::<String>();
    let routing =
        crate::messaging::memory_routing::Routing::new(hub, &crate::resolve_memory_root());
    let aliases = routing.session_aliases(&caller.session_id);
    if crate::messaging::pa_local::private_host_session(
        hub,
        &aliases,
        caller.cwd.as_deref().unwrap_or_default(),
    ) {
        return Err(forbidden("Private session approvals cannot be escalated"));
    }
    let task = hub
        .ext
        .store
        .tasks(Some(&bot.id), u64::MAX)?
        .into_iter()
        .find(|task| {
            task.kind == "task"
                && task.closed.is_none()
                && (task.session_id.is_some() && task.session_id == caller.runtime_id
                    || task
                        .session_uuid
                        .as_ref()
                        .is_some_and(|id| aliases.contains(id)))
        });
    let new_task = task.is_none();
    let saved = tasks::upsert(
        hub,
        tasks::Input {
            id: task.map(|task| task.id),
            bot: Some(bot.id.clone()),
            status: Some("needs_user".into()),
            title: new_task.then(|| "Background operation needs approval".into()),
            reason: Some(reason),
            session: new_task.then(|| tasks::SessionRef {
                runtime: "dsh".into(),
                session_id: caller.session_id.clone(),
                relation_registered: true,
                ..Default::default()
            }),
            ..Default::default()
        },
    )?;
    let tree = hub
        .store
        .document(crate::messaging::session_tree::DOCUMENT)?;
    let parent = aliases.iter().find_map(|id| {
        let link = &tree["value"]["links"][id];
        hub.is_local_node(link["child_node_id"].as_str())
            .then(|| link["parent"].as_str())
            .flatten()
    });
    if let Some(parent) = parent {
        let parent_aliases = routing.session_aliases(parent);
        if !crate::messaging::pa_local::private_host_session(
            hub,
            &parent_aliases,
            routing.session_workspace(parent).unwrap_or_default(),
        ) {
            if let Err(error) = hub.send(
                &caller.session_id,
                SendRequest {
                    target: Address {
                        node_id: hub.node_id().into(),
                        session_id: parent.into(),
                    },
                    source: None,
                    relation: None,
                    in_reply_to: None,
                    interrupt: false,
                    ttl_seconds: 86400,
                    title: Some("Background approval needed".into()),
                    content: format!(
                        "{}\nTask {} is waiting for a decision.",
                        saved.reason,
                        tasks::short_id(&saved.id)
                    ),
                    idempotency_key: format!("delegation-ask-{}", store::digest(&saved.id)),
                },
            ) {
                tracing::warn!(%error, "Could not notify dispatching session about background approval");
            }
        }
    }
    Ok(json!({"task_id":saved.id}))
}

#[test]
fn delegation_capabilities_select_targets_boards_and_background_policy() {
    let pa = SessionDelegationProfile::configured(true, false, false, None);
    assert_eq!(pa.board_scope, DelegationBoardScope::GlobalFleet);
    assert!(pa.validate_target(&json!({"bot_id":"worker"})).is_ok());
    assert!(pa.validate_target(&json!({"role_id":"reviewer"})).is_err());
    let main = SessionDelegationProfile::configured(false, true, false, None);
    assert_eq!(main.board_scope, DelegationBoardScope::SelfBoard);
    assert_eq!(main.on_ask, DelegationOnAsk::Interactive);
    assert!(main.validate_target(&json!({"role_id":"reviewer"})).is_ok());
    assert!(main.validate_target(&json!({"bot_id":"worker"})).is_err());
    let options = serde_json::from_value(json!({
        "targetScope":"Any","boardScope":"GlobalFleet","autoTriggerEditable":false,
        "onAsk":"EscalateToInbox"
    }))
    .unwrap();
    let child = SessionDelegationProfile::configured(false, false, true, Some(&options));
    assert_eq!(child.on_ask, DelegationOnAsk::EscalateToInbox);
    assert_eq!(child.board_scope, DelegationBoardScope::GlobalFleet);
    assert!(!child.auto_trigger_editable);
    assert!(child.validate_target(&json!({"bot_id":"worker"})).is_ok());
    assert_eq!(
        SessionDelegationProfile::configured(false, false, true, None).on_ask,
        DelegationOnAsk::FailFast
    );
}
