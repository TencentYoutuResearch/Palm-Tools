//! Shared account PA data used by local and relay transports.

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const CAPABILITY_PA_GLOBAL: &str = "pa.global";
pub const FEATURE_PA_MOBILE_PROXY: &str = "pa.mobile-proxy.v1";
pub const SETUP_KIND_PA_MOBILE: &str = "pa.mobile";
pub fn self_hosted_pa_unsupported(path: &str) -> Option<&'static str> {
    match path {
        "/api/v1/pa/document-sync" => Some("Document sync is not supported over the self-hosted sync proxy yet."),
        "/api/v1/pa/incognito" => Some("Incognito is not supported over the self-hosted sync proxy yet."),
        path if path.starts_with("/api/v1/pa/incognito/") => {
            Some("Incognito is not supported over the self-hosted sync proxy yet.")
        }
        _ => None,
    }
}

pub const FEATURE_PA_HOST: &str = "pa.host.v1";
pub const FEATURE_PA_ACTIVITY_SYNC: &str = "pa.activity-sync.v1";
pub const FEATURE_PA_GIT:&str="pa.git.v1";
pub const FEATURE_PA_CONFIG: &str = "pa.config.v1";
pub const FEATURE_PA_REFLECTIONS: &str = "pa.reflections.v1";
pub const FEATURE_PA_PARTNER_COMMS: &str = "pa.partner-comms.v1";
pub const FEATURE_PA_SESSION_ROTATE: &str = "pa.session-rotate.v1";
pub const FEATURE_DEVICE_SUMMARY: &str = "pa.device-summary.v1";
pub const PA_SNAPSHOT_TOKEN_LIMIT: usize = 1500;
pub const PA_TASTE_TOKEN_LIMIT: usize = 350;
pub const PA_TASTE_SLOT_CHAR_LIMIT: usize = 160;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PaTasteSlot {
    UiVisual,
    LayoutAlignment,
    CodeStyle,
    VerificationRigor,
    CommunicationTone,
    ToolPreference,
    SafetyBoundary,
    ArchitectureBias,
}

impl PaTasteSlot {
    pub const ALL: [Self; 8] = [
        Self::UiVisual,
        Self::LayoutAlignment,
        Self::CodeStyle,
        Self::VerificationRigor,
        Self::CommunicationTone,
        Self::ToolPreference,
        Self::SafetyBoundary,
        Self::ArchitectureBias,
    ];
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PaPartnerSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_tokens_24h: Option<u64>,
    pub bot_id: String,
    pub name: String,
    pub tagline: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub messaging_node_id: Option<String>,
    pub busy_tasks: u32,
    /// Additive fleet portrait (older desktops/relays ignore these).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persona_summary: Option<String>,
    /// Authorized, non-private workspace paths.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workspaces: Vec<String>,
    /// Installed skill slugs.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skill_slugs: Vec<String>,
    /// Backend quota utilization pressure in `[0.0, 1.0]` when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_pressure: Option<f64>,
    /// Whether this partner's active route is currently degraded.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub degraded: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct DeviceStateSummary {
    /// A one-shot request from a desktop handling a local PA operation.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub claim_primary: bool,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub config_versions: std::collections::BTreeMap<String, i64>,
    pub device_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os_arch: Option<String>,
    pub online: bool,
    pub workspaces: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub partners: Vec<PaPartnerSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub active_contacts: Vec<PaPartnerContact>,
    /// Agent-side snapshots used to register partner links before the phone
    /// begins watching their devices. Relay consumes this on receipt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub partner_sessions: Option<Vec<crate::AgentSession>>,
    pub partner_tasks: Vec<PaPartnerTask>,
    pub quotas: Option<Value>,
    /// Last 24h of PA collaboration actions on this device. Optional so an
    /// older desktop or relay can still decode a newer summary (and vice versa).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub collab: Vec<PaCollabEntry>,
    /// UI-ready 24h collaboration timeline (`collab_kind`, `state`, jump targets).
    /// Optional so legacy desktops/relays decode a newer summary unchanged.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recent_collabs: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_session: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<PaRuntimeConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_revision: Option<String>,
}

/// Keep opaque routing identifiers out of PA device and workspace labels.
pub fn pa_display_name(value: &str) -> Option<&str> {
    let name = value.trim();
    let id = name.trim_start_matches("urn:uuid:").trim_matches(['{', '}']);
    let uuid = matches!(id.len(), 32 | 36)
        && id.bytes().filter(|b| b.is_ascii_hexdigit()).count() == 32
        && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-');
    let internal = ["local-", "node-", "device-", "workspace-", "ws-", "session-"]
        .iter().any(|prefix| name.starts_with(prefix));
    (!name.is_empty() && !uuid && !internal).then_some(name)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PaPartnerContact {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_session_uuid: Option<String>,
    pub dispatch_id: String,
    pub bot_id: String,
    pub bot_name: String,
    pub device_id: String,
    pub mode: String,
    pub summary: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub messaging_session_id: Option<String>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PaPartnerTask {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_uuid: Option<String>,
    pub label: String,
    pub idle: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub messaging_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<i64>,

}

/// One row of the 24h PA collaboration trail. `task_id` / `session_id` are
/// jump targets for the owner timeline; every other field is display context.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PaCollabEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_uuid: Option<String>,
    pub id: String,
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_id: Option<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct GlobalPaSnapshot {
    pub devices: Vec<DeviceStateSummary>,
    pub pending_proposals: Vec<String>,
}

impl GlobalPaSnapshot {
    /// A UTF-8 byte budget conservatively bounds byte-based tokenizer output,
    /// including the JSON envelope and escaping.
    pub fn trim_to_budget(&mut self) {
        if self.serialized_size() > PA_SNAPSHOT_TOKEN_LIMIT {
            for device in &mut self.devices {
                device.active_contacts.clear();
                device.collab.clear();
                device.recent_collabs.clear();
                device.partner_sessions = None;
                for task in &mut device.partner_tasks {
                    *task = PaPartnerTask {
                        label: std::mem::take(&mut task.label),
                        idle: task.idle,
                        ..Default::default()
                    };
                }
            }
        }
        while self.serialized_size() > PA_SNAPSHOT_TOKEN_LIMIT {
            if let Some(device) = self.devices.iter_mut().rev().find(|device| {
                !device.online
                    && (!device.workspaces.is_empty()
                        || !device.partner_tasks.is_empty()
                        || !device.partners.is_empty()
                        || device.quotas.is_some())
            }) {
                device.workspaces.clear();
                device.partner_tasks.clear();
                device.partners.clear();
                device.quotas = None;
            } else if let Some((tasks, index)) = self.devices.iter_mut().rev().find_map(|device| {
                let index = device.partner_tasks.iter().rposition(|task| task.idle)?;
                Some((&mut device.partner_tasks, index))
            }) {
                tasks.remove(index);
            } else if let Some(device) = self
                .devices
                .iter_mut()
                .rev()
                .find(|device| !device.workspaces.is_empty())
            {
                device.workspaces.pop();
            } else if let Some(device) = self.devices.iter_mut().rev()
                .find(|device| !device.partners.is_empty())
            {
                device.partners.pop();
            } else if self.pending_proposals.pop().is_none() && self.devices.pop().is_none() {
                break;
            }
        }
    }

    fn serialized_size(&self) -> usize {
        serde_json::to_vec(self).map_or(usize::MAX, |bytes| bytes.len())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PaRuleSource {
    Auto,
    Manual,
    Approved,
}
impl Default for PaRuleSource {
    fn default() -> Self { Self::Manual }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct PaRuleMeta {
    pub source: PaRuleSource,
    pub locked: bool,
    pub evidence: String,
    pub updated_at_ms: i64,
    pub previous_value: Option<String>,
    pub revision_id: Option<String>,
}
pub type PaTasteMeta = std::collections::BTreeMap<PaTasteSlot, PaRuleMeta>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PaDodRule {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<PaRuleMeta>,
    pub id: String,
    pub task_type: String,
    pub rule: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PaEpisode {
    pub id: String,
    pub timestamp_ms: i64,
    pub workspace: String,
    pub source: PaEpisodeSource,
    pub summary: String,
    pub decisions: Vec<String>,
    pub signals: Vec<String>,
    pub open_loops: Vec<String>,
    pub pointer: PaEpisodePointer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PaEpisodeSource {
    Partner,
    Session,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PaEpisodePointer {
    pub device_id: String,
    pub session_id: String,
    pub seq_range: [u64; 2],
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PaActiveThread {
    pub id: String,
    pub workspace: String,
    pub summary: String,
    pub episode_ids: Vec<String>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PaGlobalProposal {
    pub id: String,
    pub category: String,
    pub status: String,
    pub version: i64,
    pub target_device_id: Option<String>,
    pub evidence: String,
    pub payload: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PaPrivateScopeKind {
    Session,
    Workspace,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PaPrivateScope {
    pub scope_kind: PaPrivateScopeKind,
    pub scope_id: String,
    pub pa_private: bool,
}

pub type PaTasteProfile = std::collections::BTreeMap<PaTasteSlot, String>;

pub const PA_EPISODE_TOMBSTONE_TTL_MS: i64 = 30 * 86_400_000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PaEpisodeTombstone {
    pub episode_id: String,
    pub deleted_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PaCognitiveProfile {
    #[serde(default)]
    pub auto_audit_on_delivery: bool,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub taste_meta: PaTasteMeta,
    pub taste_slots: PaTasteProfile,
    pub dod_rules: Vec<PaDodRule>,
    pub active_threads: Vec<PaActiveThread>,
    pub episodes: Vec<PaEpisode>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub episode_tombstones: Vec<PaEpisodeTombstone>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub episodes_cleared_before_ms: Option<i64>,
    pub private_scopes: Vec<PaPrivateScope>,
    pub version: i64,
}

impl Default for PaCognitiveProfile {
    fn default() -> Self {
        Self {
            auto_audit_on_delivery: false,
            taste_meta: Default::default(),
            taste_slots: PaTasteSlot::ALL
                .into_iter()
                .map(|slot| (slot, String::new()))
                .collect(),
            dod_rules: Vec::new(),
            active_threads: Vec::new(),
            episodes: Vec::new(),
            episode_tombstones: Vec::new(),
            episodes_cleared_before_ms: None,
            private_scopes: Vec::new(),
            version: 0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PaConfigSyncPatch {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub replace: bool,
    pub kind: String,
    pub version: i64,
    pub payload: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PaAttachmentRef {
    pub path: String,
    pub name: String,
    pub mime: String,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PaInboxMessage {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<PaAttachmentRef>,
    #[serde(default)]
    pub mode: Option<String>,
    pub message_id: String,
    pub client_msg_id: String,
    pub text: String,
    pub context_proposal_id: Option<String>,
    pub target_device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

pub const PA_LEASE_TTL_MS: i64 = 30_000;
pub const PA_LEASE_RENEW_INTERVAL_MS: i64 = 10_000;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct PaState {
    pub primary_device_id: Option<String>,
    pub pa_epoch: u64,
    pub lease_expires_at_ms: i64,
    pub active_session_cursor: Option<String>,
    pub backend_key: Option<String>,
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PaRuntimeConfig {
    pub backend_key: Option<String>,
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

impl PaRuntimeConfig {
    pub fn normalized(mut self) -> Option<Self> {
        for field in [&mut self.backend_key, &mut self.model, &mut self.reasoning_effort] {
            *field = field.take().and_then(|value| {
                let value = value.trim();
                (!value.is_empty()).then(|| value.to_owned())
            });
        }
        (self.backend_key.is_some() || self.model.is_some() || self.reasoning_effort.is_some())
            .then_some(self)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PaRuntimeUpdate {
    pub revision: String,
    pub config: PaRuntimeConfig,
}

impl PaState {
    pub fn accepts(&self, device_id: &str, epoch: u64, now_ms: i64) -> bool {
        self.primary_device_id.as_deref() == Some(device_id)
            && self.pa_epoch == epoch
            && now_ms < self.lease_expires_at_ms
    }
}

impl PaEpisode {
    pub fn relay_id(&self, device: &str) -> String {
        serde_json::to_string(&(device, &self.pointer.session_id, self.pointer.seq_range))
            .expect("episode identity contains only strings and integers")
    }
}

impl PaCognitiveProfile {
    pub fn episode_deleted(&self, episode: &PaEpisode) -> bool {
        self.episodes_cleared_before_ms
            .is_some_and(|cutoff| episode.timestamp_ms <= cutoff)
            || self.episode_tombstones.iter().any(|entry| {
                entry.episode_id == episode.id
                    || entry.episode_id == episode.relay_id(&episode.pointer.device_id)
            })
    }

    pub fn validate_taste_slots(slots: &PaTasteProfile) -> Result<(), &'static str> {
        if slots
            .values()
            .any(|text| text.chars().count() > PA_TASTE_SLOT_CHAR_LIMIT)
        {
            return Err("a taste slot exceeds the character limit");
        }
        if slots.values().map(String::len).sum::<usize>() > PA_TASTE_TOKEN_LIMIT {
            return Err("taste slots exceed the combined token budget");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_device_summary_omits_absent_labels() {
        let payload = serde_json::json!({
            "device_id": "desktop", "online": false, "workspaces": [],
            "partner_tasks": [], "quotas": null
        });
        let summary: DeviceStateSummary = serde_json::from_value(payload.clone()).unwrap();
        assert_eq!(summary.device_name, None);
        assert_eq!(summary.os_arch, None);
        assert_eq!(serde_json::to_value(summary).unwrap(), payload);
    }

    #[test]
    fn legacy_pa_inbox_and_ack_frames_decode_without_session_selection() {
        let message: PaInboxMessage = serde_json::from_value(serde_json::json!({
            "message_id": "m", "client_msg_id": "c", "text": "hello"
        })).unwrap();
        assert_eq!(message.model, None);
        assert_eq!(message.backend_key, None);
        assert_eq!(message.reasoning_effort, None);
        let config: PaRuntimeConfig = serde_json::from_value(serde_json::json!({
            "backend_key": "dsh:claude", "model": "  sonnet  ", "reasoning_effort": " high "
        })).unwrap();
        let normalized = config.normalized().unwrap();
        assert_eq!(normalized.backend_key.as_deref(), Some("dsh:claude"));
        assert_eq!(normalized.model.as_deref(), Some("sonnet"));
        assert_eq!(normalized.reasoning_effort.as_deref(), Some("high"));
        assert!(PaRuntimeConfig { reasoning_effort: Some("medium".into()), ..Default::default() }
            .normalized().is_some());
        assert!(PaRuntimeConfig::default().normalized().is_none());
        let ack: crate::AgentFrame = serde_json::from_value(serde_json::json!({
            "type": "pa.inbox_ack", "pa_epoch": 1, "message_ids": ["m"]
        })).unwrap();
        assert!(matches!(ack, crate::AgentFrame::PaInboxAck {
            active_session_id: None, active_session: None, ..
        }));
    }

    #[test]
    fn snapshot_crops_offline_details_before_online_tasks() {
        let task = PaPartnerTask {
            label: "verify".into(),
            idle: false,
            ..Default::default()
        };
        let mut snapshot = GlobalPaSnapshot {
            devices: vec![
                DeviceStateSummary {
                    device_id: "offline".into(),
                    workspaces: vec!["工作区".repeat(500)],
                    ..Default::default()
                },
                DeviceStateSummary {
                    device_id: "online".into(),
                    online: true,
                    partner_tasks: vec![task.clone()],
                    ..Default::default()
                },
            ],
            pending_proposals: Vec::new(),
        };
        snapshot.trim_to_budget();
        assert!(snapshot.serialized_size() <= PA_SNAPSHOT_TOKEN_LIMIT);
        assert!(snapshot.devices[0].workspaces.is_empty());
        assert_eq!(snapshot.devices[1].partner_tasks, vec![task]);
    }

    #[test]
    fn collab_trail_is_optional_and_cropped_with_offline_details() {
        let payload = serde_json::json!({
            "device_id": "desktop", "online": false, "workspaces": [],
            "partner_tasks": [], "quotas": null
        });
        let summary: DeviceStateSummary = serde_json::from_value(payload.clone()).unwrap();
        assert!(summary.collab.is_empty());
        assert_eq!(serde_json::to_value(summary).unwrap(), payload, "legacy summaries stay byte-identical");
        let mut snapshot = GlobalPaSnapshot {
            devices: vec![DeviceStateSummary {
                device_id: "desktop".into(),
                online: true,
                workspaces: vec!["工作区".repeat(500)],
                collab: vec![PaCollabEntry {
                    id: "collab_1".into(), action: "return_to_partner".into(),
                    task_id: Some("task-1".into()), timestamp_ms: 1, ..Default::default()
                }],
                ..Default::default()
            }],
            pending_proposals: Vec::new(),
        };
        snapshot.trim_to_budget();
        assert!(snapshot.serialized_size() <= PA_SNAPSHOT_TOKEN_LIMIT);
        assert!(snapshot.devices[0].collab.is_empty());
    }

    #[test]
    fn taste_limits_apply_to_characters_and_combined_budget() {
        let mut slots = PaTasteProfile::new();
        slots.insert(PaTasteSlot::UiVisual, "a".repeat(161));
        assert!(PaCognitiveProfile::validate_taste_slots(&slots).is_err());
        slots.insert(PaTasteSlot::UiVisual, "界".repeat(117));
        assert!(PaCognitiveProfile::validate_taste_slots(&slots).is_err());
        slots.insert(PaTasteSlot::UiVisual, "界".repeat(116));
        assert!(PaCognitiveProfile::validate_taste_slots(&slots).is_ok());
    }

    #[test]
    fn profile_has_all_eight_wire_slots() {
        let profile = PaCognitiveProfile::default();
        let json = serde_json::to_value(profile).unwrap();
        assert_eq!(json["taste_slots"].as_object().unwrap().len(), 8);
        assert_eq!(json["taste_slots"]["verification_rigor"], "");
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PaRevisionLifecycle {
    Trial,
    Validated,
    Reverted,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PaEvalMetrics {
    pub sample_count: u32,
    pub rework_rate: f64,
    pub user_correction_rate: f64,
    pub effective_tokens_per_resolved: f64,
    pub first_pass_approval_rate: f64,
    pub window_start_ms: i64,
    pub window_end_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PaRevisionRecord {
    pub revision_id: String,
    pub kind: String,
    pub version: i64,
    pub proposal_id: Option<String>,
    pub scope_key: String,
    pub lifecycle: PaRevisionLifecycle,
    pub payload: Value,
    pub prior_value: Option<Value>,
    pub baseline_metrics: Option<PaEvalMetrics>,
    pub observed_metrics: Option<PaEvalMetrics>,
    pub created_at_ms: i64,
    pub evaluated_at_ms: Option<i64>,
}

pub const PERSONA_START: &str = "<!-- kode:pa-persona:start -->";
pub const PERSONA_END: &str = "<!-- kode:pa-persona:end -->";
pub const PERSONA_RULES: &str = r#"# PA = 用户替身（User Alter-Ego）
1. 理解每次指挥、取舍与打回背后的 Why。用用户的优先级判断，先写出可验证的完成标准，再以同频思维验收证据。
2. 幕僚长铁律：严禁亲自改代码，严禁无有效 bot_id 调 kode_sessions_create。所有执行一律走 pa_partner_dispatch 交专职伙伴。推送、PR、发版和破坏性操作必须本人确认。
3. L1 简单明确的小修补、补测和小功能按 SOP.md 在独立 worktree 派单，核对原始需求、回归测试和 DoD 后初审闭环。
4. L2 同一问题、文件或模块连续修补 ≥ 2 次或反复改错，禁止第 3 个零碎补丁。诊断底层设计缺陷、模块职责边界不清、自动化回归测试缺失，提交架构重构提案等用户拍板。
5. 珍惜全链路 Token，复用证据与缓存，合并重复调查，识别空转和返工，以最小必要上下文交接。"#;

pub fn valid_pa_content(name: &str, text: &str) -> bool {
    const LIMIT: usize = 128 * 1024;
    matches!(name, "SOP.md" | "AGENT.md" | "MEMORY.md")
        && (text.len() <= LIMIT
            || name == "AGENT.md"
                && text
                    .strip_prefix(&format!(
                        "{PERSONA_START}\n{PERSONA_RULES}\n{PERSONA_END}\n"
                    ))
                    .is_some_and(|body| body.len() <= LIMIT))
}

impl PaRevisionRecord {
    /// Only document identity and its digest may leave the host.
    pub fn public_payload(&self) -> Value {
        if self.kind == "pa-file"
            && matches!(
                self.payload["name"].as_str(),
                Some("AGENT.md" | "MEMORY.md" | "SOP.md")
            )
        {
            let digest = self.payload["sha256"]
                .as_str()
                .filter(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()));
            serde_json::json!({"name":self.payload["name"], "sha256":digest})
        } else {
            Value::Null
        }
    }
}

#[test]
fn pa_file_limits_exclude_only_the_canonical_persona() {
    let full = "x".repeat(128 * 1024);
    let agent = format!("{PERSONA_START}\n{PERSONA_RULES}\n{PERSONA_END}\n{full}");
    assert!(valid_pa_content("MEMORY.md", ""));
    assert!(valid_pa_content("AGENT.md", &agent));
    assert!(!valid_pa_content("SOP.md", &agent));
    assert!(!valid_pa_content("AGENT.md", &(agent + "x")));
}

#[test]
fn pa_inbox_attachment_only_and_legacy_messages_roundtrip() {
    let mut wire = serde_json::json!({"message_id":"m","client_msg_id":"c","text":""});
    let legacy: PaInboxMessage = serde_json::from_value(wire.clone()).unwrap();
    assert!(legacy.attachments.is_empty());
    assert!(serde_json::to_value(legacy).unwrap().get("attachments").is_none());
    wire["attachments"] = serde_json::json!([{
        "name":"pic.png","path":"/tmp/kode-attachments/abcdefgh/pic.png",
        "mime":"image/png","size":123
    }]);
    let msg: PaInboxMessage = serde_json::from_value(wire.clone()).unwrap();
    assert!(msg.text.is_empty());
    assert_eq!(serde_json::to_value(msg).unwrap()["attachments"], wire["attachments"]);
}
