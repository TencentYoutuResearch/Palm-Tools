use crate::{messaging::{ext::pa_proxy, pa_local, Hub}, Ctx, EventEnvelope};
use std::collections::HashMap;

#[derive(Default)]
pub(super) struct Turns(HashMap<u64, (String, String)>);

impl Turns {
    pub(super) fn observe(&mut self, hub: &Hub, ctx: &Ctx, event: &EventEnvelope, finished: bool) {
        let id = event.session_id;
        if event.r#type == "message" {
            match event.payload["role"].as_str() {
                Some("user") => {
                    let previous = self.0.remove(&id);
                    if let Some((request, _)) = previous {
                        if !request.is_empty() { pa_proxy::wake_failed(hub, &request); }
                    }
                    let system = &event.payload["meta"]["pa_system"];
                    let marker = pa_local::active_session_id(ctx);
                    let own_session = marker.as_deref() == Some(id.to_string().as_str())
                        || ctx.runtimes.snapshot(id).is_some_and(|dto| {
                            marker.as_deref().is_some_and(|key| {
                                ["session_uuid", "runtime_session_id"].iter().any(|field| dto[*field] == key)
                            })
                        });
                    if own_session && event.payload["source_kind"] == "pa-system" && system["kind"] == "wake_decision" {
                        if let Some(request) = system["request_id"].as_str() {
                            self.0.insert(id, (request.into(), String::new()));
                        }
                    } else if own_session {
                        let decision_notice = event.payload["text"].as_str().or(event.payload["content"].as_str())
                            .and_then(crate::session_relay::incoming)
                            .and_then(|relay| relay["message_id"].as_str().and_then(|id| hub.store.get(id).ok().flatten()))
                            .is_some_and(|message| hub.is_local_node(Some(&message.source.node_id))
                                && message.source.session_id == "kode:notice:pa-decision");
                        if decision_notice {
                            self.0.insert(id, (String::new(), String::new()));
                        }
                    }

                }
                Some("assistant") => {
                    if let Some((_, summary)) = self.0.get_mut(&id) {
                        if let Some(text) = event.payload["text"].as_str().or(event.payload["content"].as_str()) {
                            *summary = text.chars().take(2000).collect();
                        }
                    }
                }
                _ => {}
            }
        } else if finished || event.r#type == "session.turn_finished" || event.r#type == "session.exited" {
            if let Some((request, summary)) = self.0.remove(&id) {
                if request.is_empty() {
                    pa_proxy::pause_for_missing_tools(hub, &summary);
                } else if event.r#type == "session.exited" || event.payload["outcome"] == "interrupted" {
                    pa_proxy::wake_failed(hub, &request);
                } else if let Err(error) = pa_proxy::save_turn_review(hub, &request, &summary) {
                    tracing::warn!(?error, "PA turn fallback review was not saved");
                    pa_proxy::wake_failed(hub, &request);
                }
            }
        }
    }
}
