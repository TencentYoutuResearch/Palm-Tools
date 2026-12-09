//! L1: Canonical JSON Schema export and automated backwards-compatibility guard.
//!
//! Follows the "The API only grows" invariant:
//! - [`protocol_schema`] generates the authoritative JSON Schema directly from
//!   the Rust protocol types via `schemars`.
//! - [`check_backwards_compatible`] compares a newly generated schema against
//!   the committed `schema/released.schema.json` baseline and fails tests on
//!   removed types/fields/enum variants, newly required fields, or type changes.

use crate::envelope::{
    Address, HeartbeatPayload, MissedPayload, ProtocolHello, StreamControl, StreamEnvelope,
};
use crate::state::{
    BackendCapabilities, BotTaskKind, BotTaskStatus, BotWatchRunStatus, CancellationState,
    CursorState, DeliveryPhase, DevicePolicyRule, DispatchConstraints, SessionLifecycle, Status,
    TaskDispatchState, TaskSessionTarget, TraceMeta,
};
use schemars::{schema_for, JsonSchema};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeSet;

/// Committed baseline schema. Bump intentionally on releases; breaking changes
/// require a new [`crate::PROTOCOL_GENERATION`].
pub const RELEASED_SCHEMA_JSON: &str = include_str!("../schema/released.schema.json");

/// Root catalog bundling every public JSON protocol contract type so a single
/// schema document covers Rust, TypeScript (`@kode/extension-sdk` / `dsh`),
/// Dart (`apps/mobile`), and external extensions.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ProtocolCatalog {
    pub hello: ProtocolHello,
    pub envelope: StreamEnvelope,
    pub control: StreamControl,
    pub heartbeat: HeartbeatPayload,
    pub missed: MissedPayload,
    pub address: Address,
    pub session_lifecycle: SessionLifecycle,
    pub message_status: Status,
    pub delivery_phase: DeliveryPhase,
    pub cancellation_state: CancellationState,
    pub cursor_state: CursorState,
    /// Optional (additive) Bot domain vocabularies: older producers never send
    /// them and older consumers ignore unknown fields.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_task_status: Option<BotTaskStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_task_kind: Option<BotTaskKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_watch_run_status: Option<BotWatchRunStatus>,
    /// Optional (additive) orchestration contracts: capabilities, dispatch,
    /// device policies and trace identity. Old catalogs never send them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend_capabilities: Option<BackendCapabilities>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_session_target: Option<TaskSessionTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_constraints: Option<DispatchConstraints>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_dispatch_state: Option<TaskDispatchState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_policy_rule: Option<DevicePolicyRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trace_meta: Option<TraceMeta>,
}

/// Generates the canonical JSON Schema document for the Kode JSON protocol stack.
pub fn protocol_schema() -> Value {
    let root = schema_for!(ProtocolCatalog);
    serde_json::to_value(&root).expect("ProtocolCatalog schema serializes to JSON")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BreakingChange {
    pub path: String,
    pub kind: &'static str,
    pub detail: String,
}

impl std::fmt::Display for BreakingChange {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "[{}] {}: {}", self.kind, self.path, self.detail)
    }
}

/// Verifies that `current` does not introduce breaking schema changes relative
/// to `released`.
///
/// Allowed (additive) changes:
/// - Adding new definitions in `definitions`
/// - Adding new optional properties to existing objects
/// - Adding new variants to existing enums
///
/// Rejected (breaking) changes:
/// - Removing an existing definition
/// - Removing an existing property from an object
/// - Making an existing or new property `required` when it was not previously required
/// - Removing an existing enum variant
/// - Changing the JSON type of an existing property or definition
pub fn check_backwards_compatible(
    released: &Value,
    current: &Value,
) -> Result<(), Vec<BreakingChange>> {
    let mut errors = Vec::new();
    compare_schema_node("#", released, current, &mut errors);

    if let Some(rel_defs) = released.get("definitions").and_then(Value::as_object) {
        let cur_defs = current.get("definitions").and_then(Value::as_object);
        for (name, rel_schema) in rel_defs {
            let path = format!("#/definitions/{name}");
            match cur_defs.and_then(|d| d.get(name)) {
                Some(cur_schema) => compare_schema_node(&path, rel_schema, cur_schema, &mut errors),
                None => errors.push(BreakingChange {
                    path,
                    kind: "removed_definition",
                    detail: format!("definition `{name}` was removed"),
                }),
            }
        }
    }

    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors)
    }
}

fn compare_schema_node(
    path: &str,
    released: &Value,
    current: &Value,
    errors: &mut Vec<BreakingChange>,
) {
    // 1. Type compatibility
    if let Some(rel_type) = released.get("type") {
        if current.get("type") != Some(rel_type) {
            errors.push(BreakingChange {
                path: path.into(),
                kind: "changed_type",
                detail: format!("expected type {rel_type}, found {:?}", current.get("type")),
            });
            return;
        }
    }

    // 2. $ref compatibility
    if let Some(rel_ref) = released.get("$ref") {
        if current.get("$ref") != Some(rel_ref) {
            errors.push(BreakingChange {
                path: path.into(),
                kind: "changed_ref",
                detail: format!("expected $ref {rel_ref}, found {:?}", current.get("$ref")),
            });
            return;
        }
    }

    // 3. String / value enum variants may only grow
    if let Some(rel_enum) = released.get("enum").and_then(Value::as_array) {
        let cur_enum = current.get("enum").and_then(Value::as_array);
        for variant in rel_enum {
            let present = cur_enum.is_some_and(|arr| arr.contains(variant));
            if !present {
                errors.push(BreakingChange {
                    path: path.into(),
                    kind: "removed_enum_variant",
                    detail: format!("enum variant {variant} was removed"),
                });
            }
        }
    }

    // 4. Object properties & required set
    if let Some(rel_props) = released.get("properties").and_then(Value::as_object) {
        let cur_props = current.get("properties").and_then(Value::as_object);
        for (prop, rel_prop_schema) in rel_props {
            let prop_path = format!("{path}/properties/{prop}");
            match cur_props.and_then(|p| p.get(prop)) {
                Some(cur_prop_schema) => {
                    compare_schema_node(&prop_path, rel_prop_schema, cur_prop_schema, errors)
                }
                None => errors.push(BreakingChange {
                    path: prop_path,
                    kind: "removed_property",
                    detail: format!("property `{prop}` was removed"),
                }),
            }
        }
    }

    let rel_required: BTreeSet<&str> = released
        .get("required")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let cur_required: BTreeSet<&str> = current
        .get("required")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    for newly_required in cur_required.difference(&rel_required) {
        errors.push(BreakingChange {
            path: format!("{path}/required"),
            kind: "new_required_property",
            detail: format!("property `{newly_required}` became required"),
        });
    }

    // 5. Array items
    if let (Some(rel_items), Some(cur_items)) = (released.get("items"), current.get("items")) {
        compare_schema_node(&format!("{path}/items"), rel_items, cur_items, errors);
    }

    // 6. Tagged union (`oneOf`) branch preservation
    if let Some(rel_one_of) = released.get("oneOf").and_then(Value::as_array) {
        let cur_one_of = current.get("oneOf").and_then(Value::as_array);
        for (idx, rel_branch) in rel_one_of.iter().enumerate() {
            let tag = branch_type_tag(rel_branch);
            let matched = cur_one_of.and_then(|branches| {
                if let Some(tag_val) = tag {
                    branches
                        .iter()
                        .find(|b| branch_type_tag(b) == Some(tag_val))
                } else {
                    branches.get(idx)
                }
            });
            match matched {
                Some(cur_branch) => compare_schema_node(
                    &format!("{path}/oneOf[{}]", tag.unwrap_or("branch")),
                    rel_branch,
                    cur_branch,
                    errors,
                ),
                None => errors.push(BreakingChange {
                    path: format!("{path}/oneOf"),
                    kind: "removed_union_variant",
                    detail: format!(
                        "union variant {:?} was removed",
                        tag.unwrap_or("<anonymous>")
                    ),
                }),
            }
        }
    }
}

fn branch_type_tag(branch: &Value) -> Option<&str> {
    branch
        .get("properties")
        .and_then(|p| p.get("type"))
        .and_then(|t| t.get("enum"))
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(Value::as_str)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn current_schema_is_backwards_compatible_with_released_baseline() {
        let released: Value =
            serde_json::from_str(RELEASED_SCHEMA_JSON).expect("valid released.schema.json");
        let current = protocol_schema();
        if let Err(changes) = check_backwards_compatible(&released, &current) {
            let report: Vec<String> = changes.into_iter().map(|c| c.to_string()).collect();
            panic!(
                "Breaking changes detected against schema/released.schema.json:\n{}",
                report.join("\n")
            );
        }
    }

    #[test]
    fn bot_domain_vocabularies_are_additive_and_catalog_serializes() {
        use crate::envelope::{Address, HeartbeatPayload, MissedPayload, ProtocolHello, StreamControl, StreamEnvelope};
        use crate::state::{BotTaskKind, BotTaskStatus, BotWatchRunStatus, CancellationState, CursorState, DeliveryPhase, SessionLifecycle, Status};
        let released: Value = serde_json::from_str(RELEASED_SCHEMA_JSON).unwrap();
        let current = protocol_schema();
        let released_defs = released["definitions"].as_object().unwrap();
        let defs = current["definitions"].as_object().unwrap();
        for name in ["BotTaskStatus", "BotTaskKind", "BotWatchRunStatus"] {
            assert!(!released_defs.contains_key(name), "{name} is a new definition");
            assert!(defs.contains_key(name), "{name} must be exported in the schema");
        }
        let variants = |name: &str| -> Vec<String> {
            defs[name]["enum"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_owned()).collect()
        };
        assert_eq!(variants("BotTaskStatus"), BotTaskStatus::ALL.iter().map(|s| s.as_str().to_owned()).collect::<Vec<_>>());
        assert_eq!(variants("BotTaskKind"), BotTaskKind::ALL.iter().map(|k| k.as_str().to_owned()).collect::<Vec<_>>());
        assert_eq!(variants("BotWatchRunStatus"), BotWatchRunStatus::ALL.iter().map(|s| s.as_str().to_owned()).collect::<Vec<_>>());
        let required = current["required"].as_array().unwrap();
        for name in ["bot_task_status", "bot_task_kind", "bot_watch_run_status"] {
            assert!(!required.contains(&json!(name)), "{name} must stay optional");
        }

        let catalog = ProtocolCatalog {
            hello: ProtocolHello::new(1),
            envelope: StreamEnvelope::new(1, 2, "session.updated", Value::Null),
            control: StreamControl::Heartbeat(HeartbeatPayload { seq: 1, ts: 2 }),
            heartbeat: HeartbeatPayload { seq: 1, ts: 2 },
            missed: MissedPayload { missed_count: 0, snapshot_seq: 1, reason: "retention_pruned".into(), active_sessions: None, snapshot: None },
            address: Address { node_id: "local".into(), session_id: "s1".into() },
            session_lifecycle: SessionLifecycle::Idle,
            message_status: Status::Queued,
            delivery_phase: DeliveryPhase::Prepared,
            cancellation_state: CancellationState::Requested,
            cursor_state: CursorState::new("local", "s1", 0, 0, 0),
            bot_task_status: Some(BotTaskStatus::InProgress),
            bot_task_kind: Some(BotTaskKind::Plan),
            bot_watch_run_status: Some(BotWatchRunStatus::NeedsUser),
            backend_capabilities: None,
            task_session_target: None,
            dispatch_constraints: None,
            task_dispatch_state: None,
            device_policy_rule: None,
            trace_meta: None,
        };
        let value = serde_json::to_value(&catalog).unwrap();
        assert_eq!(value["bot_task_status"], "in_progress");
        assert_eq!(value["bot_task_kind"], "plan");
        assert_eq!(value["bot_watch_run_status"], "needs_user");
        let mut legacy = value.clone();
        let obj = legacy.as_object_mut().unwrap();
        obj.remove("bot_task_status");
        obj.remove("bot_task_kind");
        obj.remove("bot_watch_run_status");
        let decoded: ProtocolCatalog = serde_json::from_value(legacy).unwrap();
        assert_eq!(decoded.bot_task_status, None);
        assert_eq!(decoded.bot_watch_run_status, None);
    }

    #[test]
    fn orchestration_catalog_entries_are_additive_and_defaulted() {
        let released: Value = serde_json::from_str(RELEASED_SCHEMA_JSON).unwrap();
        let current = protocol_schema();
        let released_defs = released["definitions"].as_object().unwrap();
        let defs = current["definitions"].as_object().unwrap();
        for name in [
            "BackendCapabilities",
            "TaskSessionTarget",
            "DispatchConstraints",
            "TaskDispatchState",
            "DevicePolicyRule",
            "TraceMeta",
        ] {
            assert!(!released_defs.contains_key(name), "{name} is a new definition");
            assert!(defs.contains_key(name), "{name} must be exported in the schema");
        }
        assert_eq!(
            defs["TaskDispatchState"]["enum"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap())
                .collect::<Vec<_>>(),
            TaskDispatchState::ALL
                .iter()
                .map(|s| s.as_str())
                .collect::<Vec<_>>()
        );
        let required = current["required"].as_array().unwrap();
        for name in [
            "backend_capabilities",
            "task_session_target",
            "dispatch_constraints",
            "task_dispatch_state",
            "device_policy_rule",
            "trace_meta",
            "bot_task_status",
            "bot_task_kind",
            "bot_watch_run_status",
        ] {
            assert!(!required.contains(&json!(name)), "{name} must stay optional");
        }
        // Payload-style catalog without any of the new keys still deserializes.
        let legacy = json!({
            "hello": {"protocol_version": 1},
            "envelope": {"seq": 1, "ts": 2, "type": "session.updated", "payload": null},
            "control": {"type": "stream.heartbeat", "seq": 1, "ts": 2},
            "heartbeat": {"seq": 1, "ts": 2},
            "missed": {"missed_count": 0, "snapshot_seq": 1, "reason": "broadcast_lagged"},
            "address": {"node_id": "local", "session_id": "s1"},
            "session_lifecycle": "idle",
            "message_status": "queued",
            "delivery_phase": "prepared",
            "cancellation_state": "requested",
            "cursor_state": {
                "node_id": "local", "session_id": "s1", "news": 0, "seen": 0,
                "noted": 0, "unread": 0, "unnoted": 0, "retention_floor": 0
            }
        });
        let decoded: ProtocolCatalog = serde_json::from_value(legacy).unwrap();
        assert!(decoded.backend_capabilities.is_none());
        assert!(decoded.trace_meta.is_none());
    }

    #[test]
    fn compatibility_checker_allows_additive_changes_and_rejects_breaks() {
        let baseline = json!({
            "type": "object",
            "properties": {
                "status": { "$ref": "#/definitions/Status" },
                "seq": { "type": "integer" }
            },
            "required": ["status", "seq"],
            "definitions": {
                "Status": {
                    "type": "string",
                    "enum": ["queued", "accepted"]
                }
            }
        });

        // Additive: new optional property + new enum variant + new definition
        let additive = json!({
            "type": "object",
            "properties": {
                "status": { "$ref": "#/definitions/Status" },
                "seq": { "type": "integer" },
                "trace_id": { "type": "string" }
            },
            "required": ["status", "seq"],
            "definitions": {
                "Status": {
                    "type": "string",
                    "enum": ["queued", "accepted", "expired"]
                },
                "Extra": { "type": "object" }
            }
        });
        assert!(check_backwards_compatible(&baseline, &additive).is_ok());

        // Breaking: removed property, newly required field, removed enum variant
        let breaking = json!({
            "type": "object",
            "properties": {
                "status": { "$ref": "#/definitions/Status" },
                "trace_id": { "type": "string" }
            },
            "required": ["status", "trace_id"],
            "definitions": {
                "Status": {
                    "type": "string",
                    "enum": ["queued"]
                }
            }
        });
        let errs = check_backwards_compatible(&baseline, &breaking).unwrap_err();
        let kinds: Vec<&str> = errs.iter().map(|e| e.kind).collect();
        assert!(kinds.contains(&"removed_property"));
        assert!(kinds.contains(&"new_required_property"));
        assert!(kinds.contains(&"removed_enum_variant"));
    }
}
