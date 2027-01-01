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
                        pa_proxy::wake_failed(hub, &request);
                    }
                    let system = &event.payload["meta"]["pa_system"];
                    if event.payload["source_kind"] == "pa-system" && system["kind"] == "wake_decision" {
                        let marker = pa_local::active_session_id(ctx);
                        let own_session = marker.as_deref() == Some(id.to_string().as_str())
                            || ctx.runtimes.snapshot(id).is_some_and(|dto| {
                                marker.as_deref().is_some_and(|key| {
                                    ["session_uuid", "runtime_session_id"].iter().any(|field| dto[*field] == key)
                                })
                            });
                        if let Some(request) = system["request_id"].as_str().filter(|_| own_session) {
                            self.0.insert(id, (request.into(), String::new()));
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
                if event.r#type == "session.exited" || event.payload["outcome"] == "interrupted" {
                    pa_proxy::wake_failed(hub, &request);
                } else if let Err(error) = pa_proxy::save_turn_review(hub, &request, &summary) {
                    tracing::warn!(?error, "PA turn fallback review was not saved");
                    pa_proxy::wake_failed(hub, &request);
                }
            }
        }
    }
}
