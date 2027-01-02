//! Bots ("伙伴"): named, long-lived agents the user sets up once. A bot is a
//! session template with an identity: persona, Agent, memory scope and a
//! permission ceiling. Kode owns the identity; extensions (teams, routines,
//! IM) only use it. Stored as one versioned workbench document.
use super::{delegation_roles, model::valid_id, Hub};
use anyhow::{bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;

/// Resolve presentation from the same desktop profile mapping as DSH.
pub(super) fn agent_type(agents: &Value, backend: &str) -> Option<String> {
    let profiles = agents["profiles"].as_array().into_iter().flatten();
    profiles.clone().find(|profile| {
        profile["id"].as_str().is_some_and(|id| agents["desktop_ids"][id] == backend)
    }).or_else(|| profiles.into_iter().find(|profile| profile["type"] == backend))
        .and_then(|profile| profile["type"].as_str())
        .or_else(|| {
            let kind = backend.strip_prefix("builtin-").unwrap_or(backend);
            matches!(kind, "claude" | "codex" | "cursor" | "codebuddy" | "antigravity" | "gemini" | "opencode" | "kimi").then_some(kind)
        })
        .map(str::to_owned)
}

pub(super) const DOCUMENT: &str = "bots";
const MAX_BOTS: usize = 64;
const MAX_PERSONA_BYTES: usize = 16 * 1024;
const MAX_SKILLS: usize = 32;
const MAX_POLICIES: usize = 16;
const MAX_POLICY_OPS: usize = 32;
const MAX_POLICY_PATTERN_BYTES: usize = 512;

/// Least to most permissive. A bot never runs above its ceiling.
pub const PERMISSION_MODES: &[&str] = &["plan", "default", "acceptEdits", "bypassPermissions"];

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub enum DelegationTargetScope { PartnersOnly, RolesOnly, Any }

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub enum DelegationBoardScope { GlobalFleet, SelfBoard }

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub enum DelegationOnAsk { Interactive, EscalateToInbox, FailFast }

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DelegationCapabilityConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_scope: Option<DelegationTargetScope>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub board_scope: Option<DelegationBoardScope>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_trigger_editable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub on_ask: Option<DelegationOnAsk>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BotDelegation {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger_prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<DelegationCapabilityConfig>,
    #[serde(default)]
    pub roles: Vec<delegation_roles::Role>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BotMemoryConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_recall: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_scope: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MemoryPolicy<'a> {
    pub enabled: bool,
    pub auto_recall: bool,
    pub default_scope: &'a str,
}

pub(super) fn memory_policy(bot: Option<&Bot>, global: bool) -> MemoryPolicy<'_> {
    let config = bot.and_then(|bot| bot.memory.as_ref());
    let enabled = config.and_then(|m| m.enabled).unwrap_or(global);
    MemoryPolicy {
        enabled,
        auto_recall: enabled && config.and_then(|m| m.auto_recall).unwrap_or(true),
        default_scope: config.and_then(|m| m.default_scope.as_deref()).unwrap_or("project"),
    }
}

fn default_auto_workspace_binding() -> bool {
    true
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub enum TrustLevel {
    L1,
    #[default]
    L2,
    L3,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct SignalSpec {
    pub kind: String,
    pub reference: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct BotEvolutionConfig {
    pub charter: String,
    pub signals: Vec<SignalSpec>,
    pub trust_overrides: std::collections::BTreeMap<String, TrustLevel>,
    pub daily_attention_cap: Option<u8>,
    pub category_cooldown_ms: std::collections::BTreeMap<String, u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Bot {
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub avatar: Option<String>,
    /// Sidebar/card background style (`auto`, `none`, `preset:<id>`, `color:#rrggbb`, etc.).
    #[serde(default)]
    pub banner: Option<String>,
    #[serde(default)]
    pub persona: String,
    /// One line shown under the name wherever the bot is listed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tagline: Option<String>,
    /// Skills installed into the bot's own folder.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skills: Vec<BotSkill>,
    /// Recommended template the bot was made from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template: Option<String>,
    /// Messages the bot sends outside Kode (WeCom): `direct` (default) or
    /// `draft`, which waits for the user to approve each one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outbound: Option<String>,
    /// Agent that runs the bot (a backend key such as `claude`).
    pub backend_key: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(default = "default_ceiling")]
    pub permission_ceiling: String,
    #[serde(default)]
    pub default_cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workspaces: Vec<String>,
    #[serde(default = "default_auto_workspace_binding")]
    pub auto_workspace_binding: bool,
    #[serde(default)]
    pub dismissed_workspaces: Vec<String>,
    /// The bot's long-lived conversation ("main session"): the one its
    /// contact entry opens. Set by the front end that runs it.
    #[serde(default)]
    pub main_session: Option<MainSession>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub pinned_at: Option<u64>,
    /// Per-device x per-workspace policy rules; they only ever tighten the
    /// global `permission_ceiling`. Stored with the identity so policy gate,
    /// scheduler and Mobile read the same rules. Additive/defaulted so older
    /// bot documents parse unchanged.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub policies: Vec<kode_protocol::DevicePolicyRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation: Option<BotDelegation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory: Option<BotMemoryConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evolution: Option<BotEvolutionConfig>,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub updated_at: u64,
}

/// A skill the front end installed under the bot's folder. Kode records it;
/// the files themselves are the front end's.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct BotSkill {
    pub slug: String,
    /// `skillhub` or `local`.
    pub source: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, rename = "inheritToChildren", alias = "inherit_to_children")]
    pub inherit_to_children: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct MainSession {
    /// Front end that runs it, such as `dsh`.
    pub runtime: String,
    pub session_id: String,
}

fn is_ephemeral_gui_runtime_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("gui:") else { return false };
    let Some((pid, seq)) = rest.split_once(':') else { return false };
    !pid.is_empty()
        && !seq.is_empty()
        && pid.bytes().all(|b| b.is_ascii_digit())
        && seq.bytes().all(|b| b.is_ascii_digit())
}

/// Prefer the most recent matching row on the original runtime, then any
/// attached runtime. Reuse the caller's live batch for every bot.
pub(crate) fn live_main<'a>(rows: &'a [Value], main: &MainSession, aliases: &[String]) -> Option<&'a Value> {
    let matches = |key: &str| !key.is_empty() && (key == main.session_id || aliases.iter().any(|s| s == key));
    rows.iter().filter(|row| {
        let dto = &row["dto"];
        dto["status"] != "exited" && dto["runtime_online"] == true
            && (dto["native_process_id"].is_null() || dto["owner_alive"] == true)
            && row["local_id"].as_u64().is_some_and(|id| {
                matches(&format!("kode:runtime:gui:{id}"))
                    || ["runtime_session_id", "session_uuid", "native_thread_id"]
                        .iter().any(|field| dto[*field].as_str().is_some_and(matches))
            })
    }).max_by_key(|row| row["dto"]["runtime"] == main.runtime)
}

#[test]
fn live_main_prefers_latest_attached_owner_and_skips_exited_aliases() {
    let main = MainSession { runtime: "dsh".into(), session_id: "old".into() };
    let rows = [
        json!({"local_id":1,"dto":{"runtime":"dsh","runtime_online":true,"session_uuid":"thread"}}),
        json!({"local_id":2,"dto":{"runtime":"dsh","runtime_online":true,"session_uuid":"thread"}}),
        json!({"local_id":3,"dto":{"runtime":"gui","runtime_online":true,"session_uuid":"thread"}}),
        json!({"local_id":4,"dto":{"runtime":"dsh","runtime_online":true,"runtime_session_id":"old","status":"exited"}}),
        json!({"local_id":5,"dto":{"runtime":"dsh","runtime_online":false,"runtime_session_id":"old"}}),
    ];
    assert!(live_main(&rows, &main, &[]).is_none());
    assert_eq!(live_main(&rows, &main, &["thread".into()]).unwrap()["local_id"], 2);
    assert_eq!(live_main(&rows[2..], &main, &["thread".into()]).unwrap()["local_id"], 3);
}

fn default_ceiling() -> String {
    "default".into()
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct Roster {
    #[serde(default)]
    pub bots: Vec<Bot>,
    /// Where bots without their own workspace keep one; default
    /// `~/.kode/plugins/bots`.
    #[serde(default)]
    pub root: Option<String>,
    /// dsh sessions that belong to a bot although they run elsewhere (made
    /// before the bot had its own folder, or moved to it by the user):
    /// session id → bot id.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub adopted: std::collections::BTreeMap<String, String>,
    /// Bot notifications in this local-time window wait and arrive as one digest per bot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quiet_hours: Option<QuietHours>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct QuietHours {
    /// `HH:MM`; a window may cross midnight (`22:00`–`08:00`).
    pub start: String,
    pub end: String,
}

fn minutes(hhmm: &str) -> Option<u32> {
    let (h, m) = hhmm.split_once(':')?;
    let (h, m): (u32, u32) = (h.parse().ok()?, m.parse().ok()?);
    (h < 24 && m < 60 && hhmm.len() == 5).then_some(h * 60 + m)
}

impl QuietHours {
    pub fn validate(&self) -> Result<()> {
        match (minutes(&self.start), minutes(&self.end)) {
            (Some(a), Some(b)) if a != b => Ok(()),
            _ => bail!("免打扰时段要写成 HH:MM，且开始和结束不能相同"),
        }
    }

    /// Is `now` (minutes since local midnight) inside the window?
    pub fn contains(&self, now: u32) -> bool {
        let (Some(start), Some(end)) = (minutes(&self.start), minutes(&self.end)) else { return false };
        if start < end { (start..end).contains(&now) } else { now >= start || now < end }
    }
}

impl Roster {
    pub fn root(&self) -> PathBuf {
        self.root.as_deref().map(PathBuf::from).unwrap_or_else(default_root)
    }
}

pub fn default_root() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/")).join(".kode/plugins/bots")
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum Change {
    Upsert { bot: Bot },
    Delete { id: String },
    SetPinned { id: String, pinned: bool },
    MarkNotificationsRead { id: String },
    /// Point a bot at its main session, or clear it with `None`.
    SetMainSession { id: String, session: Option<MainSession> },
    /// Ensure a bot's workspace & home folder exist and repair skill symlinks.
    PrepareHome { id: String },
    /// Move the folder that holds bots' own workspaces (`None` = default).
    SetRoot { root: Option<String> },
    /// File a dsh session under a bot (`id: None` releases it).
    Adopt { session: String, id: Option<String> },
    SetQuietHours { quiet_hours: Option<QuietHours> },
}

pub(super) fn normalize_workspaces(paths: Vec<String>) -> Result<Vec<String>> {
    let mut result = Vec::new();
    for raw in paths {
        let path = std::path::Path::new(raw.trim());
        if !path.is_absolute() || raw.trim().chars().any(char::is_control) {
            bail!("workspace must be an absolute path");
        }
        let normalized = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
        let normalized = kode_core::pty::simplify_windows_path(&normalized).to_string_lossy().into_owned();
        if !result.contains(&normalized) {
            result.push(normalized);
        }
    }
    if result.len() > 32 {
        bail!("at most 32 associated workspaces");
    }
    Ok(result)
}

pub(super) fn workspace_change(current: &[String], action: &str, requested: &[String]) -> Result<Vec<String>> {
    let current = normalize_workspaces(current.to_vec())?;
    let requested = normalize_workspaces(requested.to_vec())?;
    normalize_workspaces(match action {
        "add" => current.into_iter().chain(requested).collect(),
        "remove" => current.into_iter().filter(|path| !requested.contains(path)).collect(),
        "set" => requested,
        _ => bail!("workspace action must be add, remove or set"),
    })
}

pub(super) fn apply_workspace_change(hub: &Hub, id: &str, action: &str, requested: &[String], previous: &[String], registration: Option<super::workspaces::Registration>) -> Result<()> {
    let _gate = hub.gate.lock();
    let (revision, mut roster) = roster(hub)?;
    let bot = roster.bots.iter_mut().find(|bot| bot.id == id).context("unknown bot")?;
    if action == "set" && bot.workspaces != previous && bot.workspaces != requested {
        bail!("associated workspaces have changed since the request");
    }
    if action != "remove" && !requested.iter().all(|path| super::workspaces::canonical(path).is_ok_and(|resolved| resolved == *path)) {
        bail!("requested workspace is no longer an available directory");
    }
    bot.workspaces = workspace_change(&bot.workspaces, action, requested)?;
    bot.updated_at = crate::now_ms();
    let mut edits = vec![(DOCUMENT, revision, serde_json::to_value(&roster)?)];
    if action != "remove" {
        if let Some(registration) = registration {
            if let Some((revision, value)) = super::workspaces::prepare_registration(hub, requested, registration.title)? {
                edits.push(("workspaces", revision, value));
            }
        }
    }
    hub.store.save_documents(edits)?;
    Ok(())
}

impl Bot {
    pub fn authorized_workspaces(&self) -> impl Iterator<Item = &str> {
        self.default_cwd.as_deref().into_iter().chain(self.workspaces.iter().map(String::as_str))
    }

    /// The bot's own workspace, where its main conversation runs: always its
    /// home under the roster root (`root/<id>`), so the generated `AGENTS.md`
    /// / `CLAUDE.md` and skill links apply. A legacy `default_cwd` is still
    /// read, but only as an associated project (`authorized_workspaces`) and
    /// as the fallback of task runs (`task_workspace`). Created on first use.
    pub fn workspace(&self, root: &std::path::Path) -> PathBuf {
        self.home(root)
    }

    /// Where a task run (watch, connector) that names no folder works: a
    /// legacy `default_cwd` keeps its old behavior, else the bot's home.
    pub fn task_workspace(&self, root: &std::path::Path) -> PathBuf {
        self.default_cwd.as_deref().map(PathBuf::from).unwrap_or_else(|| self.home(root))
    }

    pub fn ensure_task_workspace(&self, root: &std::path::Path) -> Result<PathBuf> {
        let path = self.task_workspace(root);
        std::fs::create_dir_all(&path).with_context(|| format!("cannot create {}", path.display()))?;
        Ok(path)
    }

    /// The bot's own folder, whatever its workspace: generated assets and
    /// other side sessions live here, apart from every other bot.
    pub fn home(&self, root: &std::path::Path) -> PathBuf {
        root.join(&self.id)
    }

    pub fn ensure_workspace(&self, root: &std::path::Path) -> Result<PathBuf> {
        let path = self.workspace(root);
        std::fs::create_dir_all(&path).with_context(|| format!("cannot create {}", path.display()))?;
        Ok(path)
    }

    pub fn memory_scope(&self) -> String {
        format!("bot:{}", self.id)
    }

    /// Persona text for the session's system prompt (or first message).
    pub fn persona_prompt(&self) -> String {
        kode_core::session::persona_prompt(&self.name, &self.persona, &self.memory_scope())
    }

    /// What extensions may see: identity and limits, not the persona text.
    /// `policies` is deliberately absent: the extension only receives the
    /// already-evaluated ceiling/decision, never the rule table itself.
    pub fn public(&self) -> Value {
        json!({
            "id": self.id, "name": self.name, "avatar": self.avatar, "banner": self.banner,
            "tagline": self.tagline, "skills": self.skills.iter().map(|s| &s.slug).collect::<Vec<_>>(),
            "backend_key": self.backend_key, "model": self.model, "reasoning_effort": self.reasoning_effort,
            "permission_ceiling": self.permission_ceiling, "memory_scope": self.memory_scope(),
            "main_session": self.main_session,
        })
    }

    fn validate(&self) -> Result<()> {
        let name = self.name.trim();
        if name.is_empty() || name.chars().count() > 80 {
            bail!("bot name must have 1 to 80 characters")
        }
        if self.persona.len() > MAX_PERSONA_BYTES {
            bail!("persona must stay under 16 KiB")
        }
        if self.evolution.as_ref().is_some_and(|config| config.charter.len() > 2048) {
            bail!("evolution charter exceeds 2048 bytes")
        }
        if !valid_id(&self.backend_key) {
            bail!("invalid backend_key")
        }
        if self.reasoning_effort.as_ref().is_some_and(|v| v.trim().is_empty() || v.len() > 64 || v.chars().any(char::is_control)) {
            bail!("invalid reasoning effort")
        }
        if !PERMISSION_MODES.contains(&self.permission_ceiling.as_str()) {
            bail!("permission_ceiling must be one of {}", PERMISSION_MODES.join(", "))
        }
        if self.default_cwd.as_deref().is_some_and(|cwd| !std::path::Path::new(cwd).is_absolute()) {
            bail!("default_cwd must be an absolute path")
        }
        if self.avatar.as_ref().is_some_and(|a| a.len() > 256)
            || self.banner.as_ref().is_some_and(|b| b.len() > 256 || b.chars().any(|c| c.is_control()))
            || self.model.as_ref().is_some_and(|m| m.len() > 160)
        {
            bail!("avatar, banner, or model is invalid or too long")
        }
        let line = |value: &Option<String>, max: usize| value.as_ref().is_some_and(|v| v.chars().count() > max || v.chars().any(|c| c.is_control()));
        if line(&self.tagline, 120) || line(&self.template, 64) {
            bail!("tagline or template is invalid or too long")
        }
        if self.outbound.as_deref().is_some_and(|mode| !["direct", "draft"].contains(&mode)) {
            bail!("outbound must be direct or draft")
        }
        self.validate_policies()?;
        if let Some(config) = &self.delegation {
            delegation_roles::validate_roles(&config.roles)?;
            if config.trigger_prompt.as_deref().is_some_and(|prompt| {
                prompt.chars().count() > 4000
                    || prompt.chars().any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
            }) {
                bail!("invalid delegation trigger prompt (maximum 4000 characters)")
            }
        }
        if let Some(scope) = self.memory.as_ref().and_then(|m| m.default_scope.as_deref()) {
            if !matches!(scope, "bot" | "project" | "shared") {
                bail!("memory defaultScope must be bot, project or shared")
            }
        }
        if self.skills.len() > MAX_SKILLS {
            bail!("at most {MAX_SKILLS} skills")
        }
        let mut seen = std::collections::HashSet::new();
        for skill in &self.skills {
            let slug_ok = !skill.slug.is_empty() && skill.slug.len() <= 128
                && skill.slug.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)) && !skill.slug.starts_with('.');
            if !slug_ok || !seen.insert(skill.slug.as_str()) || !["skillhub", "local"].contains(&skill.source.as_str())
                || skill.name.trim().is_empty() || line(&Some(skill.name.clone()), 120)
                || skill.description.as_ref().is_some_and(|d| d.chars().count() > 1024)
            {
                bail!("invalid skill {}", skill.slug)
            }
        }
        Ok(())
    }

    /// Rules are declarative but still user input: keep every pattern, ceiling,
    /// step-up hint and approval operation bounded before persisting a bot.
    fn validate_policies(&self) -> Result<()> {
        if self.policies.len() > MAX_POLICIES {
            bail!("at most {MAX_POLICIES} device policies")
        }
        for rule in &self.policies {
            if rule.node_pattern.len() > MAX_POLICY_PATTERN_BYTES
                || rule.workspace_pattern.len() > MAX_POLICY_PATTERN_BYTES
                || rule.node_pattern.chars().any(|c| c.is_control())
                || rule.workspace_pattern.chars().any(|c| c.is_control())
            {
                bail!("policy node/workspace pattern is invalid or too long")
            }
            if rule
                .permission_ceiling
                .as_deref()
                .is_some_and(|ceiling| !PERMISSION_MODES.contains(&ceiling))
            {
                bail!("policy permission_ceiling must be one of {}", PERMISSION_MODES.join(", "))
            }
            if let Some(step_up) = rule.step_up.as_deref() {
                if step_up.trim().is_empty()
                    || step_up.len() > 128
                    || step_up.chars().any(|c| c.is_control())
                {
                    bail!("policy step_up must be nonempty and at most 128 UTF-8 bytes")
                }
            }
            if rule.require_approval_ops.len() > MAX_POLICY_OPS
                || rule.require_approval_ops.iter().any(|op| {
                    op.trim().is_empty() || op.len() > 64 || op.chars().any(|c| c.is_control())
                })
            {
                bail!("a policy has at most {MAX_POLICY_OPS} bounded approval operations")
            }
        }
        Ok(())
    }
}

fn rank(mode: &str) -> Option<usize> {
    PERMISSION_MODES.iter().position(|m| *m == mode)
}

/// The mode a bot session starts in: the request, or `default`, but never
/// above the ceiling. Asking for more than the ceiling is refused, not
/// silently lowered, so a caller cannot mistake a plan-only bot for a writer.
pub fn effective_permission(requested: Option<&str>, ceiling: &str) -> Result<String> {
    let ceiling_rank = rank(ceiling).context("invalid permission ceiling")?;
    let requested = match requested {
        Some("bypass") => "bypassPermissions",
        Some(mode) => mode,
        None => return Ok(PERMISSION_MODES[ceiling_rank.min(1)].into()),
    };
    let requested_rank = rank(requested).context("unsupported permission mode")?;
    if requested_rank > ceiling_rank {
        bail!("this bot is limited to {ceiling}")
    }
    Ok(requested.into())
}

pub fn roster(hub: &Hub) -> Result<(u64, Roster)> {
    let document = hub.store.document(DOCUMENT)?;
    let revision = document["revision"].as_u64().unwrap_or(0);
    let value = &document["value"];
    let roster = if value.is_null() { Roster::default() } else { serde_json::from_value(value.clone())? };
    Ok((revision, roster))
}

/// Follow a bot's main conversation after a restart: the same CLI thread can
/// come back under a new runtime session id (DSH `import_session`), while the
/// roster still points at the cold, `exited` row. Alias projections already
/// resolve that successor for readers; this makes the stored pointer catch up
/// too, so notices, `main_aliases` and mobile/desktop labels agree.
///
/// Idempotent (a live pointer is never touched), and deliberately narrow:
/// only the live successor of the *same* thread in the *same* working folder,
/// never an adopted or parented helper/subtask, never a session another bot
/// claims as its main conversation.
pub fn follow_main_sessions(hub: &Hub) -> Result<Vec<String>> {
    let (_, initial) = roster(hub)?;
    let Some(ctx) = hub.ctx.upgrade() else { return Ok(vec![]) };
    let stale: Vec<(String, MainSession)> = initial
        .bots
        .iter()
        .filter_map(|bot| {
            let main = bot.main_session.as_ref()?;
            let id = ctx.runtimes.find(&main.runtime, &main.session_id)?;
            ctx.runtimes
                .snapshot(id)
                .is_some_and(|dto| dto["status"] == "exited")
                .then(|| (bot.id.clone(), main.clone()))
        })
        .collect();
    if stale.is_empty() {
        return Ok(vec![]);
    }
    let graph = super::bot_prompt::session_alias_graph(hub, &ctx.runtimes.shared_identities());
    let snapshots = ctx.runtimes.directory(None, true);
    let tree = hub.store.document(super::session_tree::DOCUMENT).unwrap_or_default();
    let mut links = tree["value"]["links"].as_object().cloned().unwrap_or_default();
    fn cwd(dto: &Value) -> Option<&str> {
        dto["execution_cwd"].as_str().or_else(|| dto["cwd"].as_str())
    }
    let keys = |snap: &Value| -> Vec<String> {
        let dto = &snap["dto"];
        let mut out: Vec<String> = ["runtime_session_id", "session_uuid", "native_thread_id"]
            .iter()
            .filter_map(|field| dto[*field].as_str().filter(|v| !v.is_empty()).map(str::to_owned))
            .collect();
        if let Some(id) = snap["local_id"].as_u64().or_else(|| dto["id"].as_u64()) {
            out.push(format!("kode:runtime:gui:{id}"));
            out.push(id.to_string());
        }
        out
    };
    let mut followed = vec![];
    let mut assigned: Vec<String> = vec![];
    for (bot_id, main) in stale {
        // Re-read: an earlier bot in this pass may already have claimed a
        // session, and a user can set a main conversation at any time.
        let Ok((_, fresh)) = roster(hub) else { break };
        let claimed: Vec<&str> = fresh
            .bots
            .iter()
            .filter(|bot| bot.id != bot_id)
            .filter_map(|bot| bot.main_session.as_ref().map(|main| main.session_id.as_str()))
            .collect();
        let Some(old) = ctx.runtimes.find(&main.runtime, &main.session_id).and_then(|id| ctx.runtimes.snapshot(id)) else { continue };
        let aliases = super::bot_prompt::expand_session_key(&main.session_id, &graph);
        let Some(candidate) = live_main(&snapshots, &main, &aliases) else { continue };
        let dto = &candidate["dto"];
        if dto["status"] == "exited" || !dto["parent_session_id"].is_null() || dto["child_kind"].is_string() {
            continue;
        }
        let identity = keys(candidate);
        // An older watch dispatcher could write the bot's own live successor
        // back to the cold pointer as a `watch` child. That is a
        // self-reference, not a real child: keeping it would make this heal
        // loop skip the bot forever. Drop only watch edges pointing at the
        // old main line; helper/subtask links still block the promotion.
        let blocked: Vec<&String> = identity.iter().filter(|key| links.contains_key(*key)).collect();
        let stale_edges: Vec<String> = blocked
            .iter()
            .filter(|key| links.get(key.as_str()).is_some_and(|row| {
                row["kind"] == "watch"
                    && row["parent"].as_str().is_some_and(|parent| aliases.iter().any(|alias| alias == parent))
            }))
            .map(|key| (*key).clone())
            .collect();
        if !stale_edges.is_empty() {
            super::session_tree::unlink(&hub.store, &stale_edges);
            for key in &stale_edges {
                links.remove(key);
            }
        }
        if blocked.len() > stale_edges.len() {
            continue;
        }
        if identity.iter().any(|key| claimed.contains(&key.as_str())) || assigned.iter().any(|key| identity.contains(key)) {
            continue;
        }
        if fresh.adopted.iter().any(|(session, owner)| owner != &bot_id && identity.contains(session)) {
            continue;
        }
        // Same bot line: the successor keeps the old conversation's working
        // folder when both rows published one. A workspace-bound main session
        // that never published a cwd still follows the alias graph above.
        if let (Some(old_cwd), Some(new_cwd)) = (cwd(&old), cwd(dto)) {
            if old_cwd != new_cwd {
                continue;
            }
        }
        let Some(session_id) = dto["runtime_session_id"].as_str().filter(|v| !v.is_empty()) else { continue };
        let runtime = dto["runtime"].as_str().unwrap_or(&main.runtime).to_owned();
        let Some(current) = fresh.bots.iter().find(|bot| bot.id == bot_id).and_then(|bot| bot.main_session.as_ref()) else { continue };
        if current.runtime == runtime && current.session_id == session_id {
            continue;
        }
        change(hub, Change::SetMainSession { id: bot_id.clone(), session: Some(MainSession { runtime, session_id: session_id.to_owned() }) })?;
        assigned.push(session_id.to_owned());
        followed.push(bot_id);
    }
    Ok(followed)
}

pub(super) fn validate_delegation_update(
    hub: &Hub, bot: &Bot, version: u64, delegation: Option<BotDelegation>,
) -> Result<Option<BotDelegation>> {
    let (current, mut roster) = roster(hub)?;
    if current != version {
        return Err(RevisionConflict.into());
    }
    let mut next = bot.clone();
    next.delegation = delegation;
    apply_with_options(&mut roster, Change::Upsert { bot: next }, crate::now_ms(), true)?;
    Ok(roster.bots.into_iter().find(|row| row.id == bot.id)
        .context("partner disappeared during validation")?.delegation)
}

pub(super) fn replace_at(hub: &Hub, bot: Bot, revision: u64) -> Result<()> {
    // Both nulls are explicit clears, including a return to inherited roles.
    let fields = serde_json::json!({"delegation":bot.delegation,"reasoning_effort":bot.reasoning_effort});
    change_with_saved_id(hub, Change::Upsert { bot }, Some(&fields), Some(revision), None)?;
    Ok(())
}

pub fn change(hub: &Hub, change: Change) -> Result<Roster> {
    change_with_saved_id(hub, change, None, None, None).map(|result| result.roster)
}

pub struct ChangeResult {
    pub revision: u64,
    pub roster: Roster,
    pub saved_id: Option<String>,
    pub warnings: Vec<Value>,
}

#[derive(Debug)]
pub struct RevisionConflict;
impl std::fmt::Display for RevisionConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("configuration changed; reload before saving")
    }
}
impl std::error::Error for RevisionConflict {}

pub async fn change_request(hub: &std::sync::Arc<Hub>, mut body: Value) -> Result<ChangeResult> {
    let fields = body.as_object_mut().context("expected a bot change object")?;
    let expected = fields.remove("expected_version").map(serde_json::from_value).transpose()?;
    let pinned = if fields.get("action").is_some_and(|action| action == "upsert") {
        fields.remove("pinned").map(serde_json::from_value).transpose()?
    } else {
        None
    };
    let change = Change::deserialize(&body)?;
    change_with_saved_id(hub, change, Some(&body["bot"]), expected, pinned)
}

fn change_with_saved_id(hub: &Hub, mut change: Change, payload: Option<&Value>, expected: Option<u64>, pinned: Option<bool>) -> Result<ChangeResult> {
    if let Change::MarkNotificationsRead { id } = change {
        let roster = super::ext::attention::mark_read(hub, &id)?;
        return Ok(ChangeResult { revision: 0, roster, saved_id: None, warnings: vec![] });
    }
    let deleted = match &change { Change::Delete { id } => Some(id.clone()), _ => None };
    // Same lock order as resolve-skill-conflict. Commit both documents at once.
    let _extensions = deleted.as_ref().map(|_| hub.extensions.gate.lock());
    let _gate = hub.gate.lock();
    let (revision, mut roster) = roster(hub)?;
    if expected.is_some_and(|expected| expected != revision) {
        return Err(RevisionConflict.into());
    }
    let mut delegation_explicit = false;
    if let Change::Upsert { bot } = &mut change {
        // Merge under the same lock as the write. JSON null deliberately
        // clears an override; an omitted key from an old editor preserves it.
        let omitted = |key: &str| payload.is_some_and(|v| v.get(key).is_none());
        delegation_explicit = payload.map_or(bot.delegation.is_some(), |v| v.get("delegation").is_some_and(|d| !d.is_null()));
        if let Some(existing) = roster.bots.iter().find(|row| row.id == bot.id) {
            if omitted("reasoning_effort") {
                bot.reasoning_effort.clone_from(&existing.reasoning_effort);
            }
            if omitted("default_cwd") {
                bot.default_cwd.clone_from(&existing.default_cwd);
            }
            if omitted("auto_workspace_binding") {
                bot.auto_workspace_binding = existing.auto_workspace_binding;
            }
            if omitted("dismissed_workspaces") {
                bot.dismissed_workspaces.clone_from(&existing.dismissed_workspaces);
            }
            if omitted("workspaces") {
                bot.workspaces.clone_from(&existing.workspaces);
            }
            if omitted("delegation") || (payload.is_none() && bot.delegation.is_none()) {
                bot.delegation.clone_from(&existing.delegation);
            }
            if omitted("memory") || (payload.is_none() && bot.memory.is_none()) {
                bot.memory.clone_from(&existing.memory);
            }
        }
    }
    if let Change::Adopt { session, id: Some(_) } = &change {
        if hub.ctx.upgrade().is_some_and(|ctx| super::ext::session_tools::is_partner_main(hub, &ctx, session, None)) {
            bail!("a partner main conversation cannot be adopted as a child");
        }
    }
    let prepare_only = match &change { Change::PrepareHome { id } => Some(id.clone()), _ => None };
    let upsert = matches!(&change, Change::Upsert { .. });
    let saved_id = apply_with_options(&mut roster, change, crate::now_ms(), delegation_explicit)?;
    if let Some(id) = prepare_only {
        if let Some(bot) = roster.bots.iter().find(|b| b.id == id) {
            super::bot_prompt::prepare_bot_home(hub, bot, &roster.root())?;
        }
        return Ok(ChangeResult { revision, roster, saved_id, warnings: vec![] });
    }
    if let (Some(id), Some(pinned)) = (&saved_id, pinned) {
        apply(&mut roster, Change::SetPinned { id: id.clone(), pinned }, crate::now_ms())?;
    }
    let mut edits = vec![(DOCUMENT, revision, serde_json::to_value(&roster)?)];
    if let Some(id) = deleted {
        let mut doc = hub.store.document("agent-hub")?;
        if super::extensions::scope::prune(&mut doc["value"], &id) {
            edits.push(("agent-hub", doc["revision"].as_u64().unwrap(), doc["value"].take()));
        }
    }
    hub.store.save_documents(edits).map_err(|error| {
        if error.to_string() == RevisionConflict.to_string() {
            RevisionConflict.into()
        } else {
            error
        }
    })?;
    // A profile edit refreshes the rule files of a home that already exists
    // (unchanged content is not rewritten); new homes are made on first use.
    if let (true, Some(id)) = (upsert, &saved_id) {
        if let Some(bot) = roster.bots.iter().find(|b| &b.id == id) {
            super::bot_prompt::refresh_bot_rule_files(hub, bot, &roster.root());
        }
    }
    if super::pa_home::home_path(hub).is_ok_and(|dir|dir.join("AGENTS.md").is_file()) {
        super::pa_home::refresh_rules(hub);
    }
    Ok(ChangeResult { revision: revision + 1, roster, saved_id, warnings: vec![] })
}

pub const DEFAULT_CWD_PROJECT_ERROR: &str = "伙伴主会话固定在伙伴自己的空间（botHome），不能再把 default_cwd 设为项目路径；请把项目加入关联工作区（workspaces）。 / default_cwd can no longer point at a project: a partner's main conversation runs in its own home; add the project to `workspaces` instead.";

fn same_path(a: &std::path::Path, b: &std::path::Path) -> bool {
    a == b || matches!((a.canonicalize(), b.canonicalize()), (Ok(x), Ok(y)) if x == y)
}

/// `default_cwd` is kept for reading old rosters only. A save may keep the
/// stored legacy value or clear it; pointing it at the bot's home is the same
/// as clearing it. Setting a new or different project path is refused so the
/// main conversation stays in the home; associate projects via `workspaces`.
fn legacy_default_cwd(requested: Option<String>, previous: Option<&str>, root: &std::path::Path, id: &str) -> Result<Option<String>> {
    let Some(cwd) = requested.filter(|cwd| !cwd.is_empty()) else { return Ok(None) };
    let path = std::path::Path::new(&cwd);
    let home_like = if id.is_empty() { path.starts_with(root) || same_path(path, root) } else { same_path(path, &root.join(id)) };
    if home_like {
        return Ok(None);
    }
    if previous.is_some_and(|old| old == cwd || same_path(std::path::Path::new(old), path)) {
        return Ok(previous.map(str::to_owned));
    }
    bail!(DEFAULT_CWD_PROJECT_ERROR)
}

pub(super) fn apply(roster: &mut Roster, change: Change, now: u64) -> Result<Option<String>> {
    apply_with_options(roster, change, now, true)
}

fn apply_with_options(roster: &mut Roster, change: Change, now: u64, validate_bot_refs: bool) -> Result<Option<String>> {
    match change {
        Change::Upsert { mut bot } => {
            bot.name = bot.name.trim().into();
            bot.workspaces = normalize_workspaces(bot.workspaces)?;
            bot.dismissed_workspaces = normalize_workspaces(bot.dismissed_workspaces)?;
            // Validate like associated workspaces, but retain the chosen launch
            // path (including symlink spelling) for terminal and GUI sessions.
            if let Some(cwd) = &mut bot.default_cwd {
                *cwd = cwd.trim().to_owned();
                if !cwd.is_empty() {
                    normalize_workspaces(vec![cwd.clone()])?;
                }
            }
            let previous = roster.bots.iter().find(|b| !bot.id.is_empty() && b.id == bot.id).and_then(|b| b.default_cwd.as_deref());
            bot.default_cwd = legacy_default_cwd(bot.default_cwd.take(), previous, &roster.root(), &bot.id)?;
            if let Some(config) = &mut bot.delegation {
                for role in &mut config.roles {
                    role.sanitize();
                }
            }
            bot.validate()?;
            if validate_bot_refs {
                if let Some(config) = &bot.delegation {
                    let owner_id = (!bot.id.is_empty()).then_some(bot.id.as_str());
                    let previous_roles = owner_id.and_then(|id| {
                        roster
                            .bots
                            .iter()
                            .find(|existing| existing.id == id)
                            .and_then(|existing| existing.delegation.as_ref())
                            .map(|delegation| delegation.roles.as_slice())
                    });
                    delegation_roles::validate_bot_references(
                        &config.roles,
                        roster,
                        owner_id,
                        previous_roles,
                    )?;
                }
            }
            bot.updated_at = now;
            if let Some(existing) = roster.bots.iter_mut().find(|b| !bot.id.is_empty() && b.id == bot.id) {
                bot.created_at = existing.created_at;
                // Profile edits can arrive with stale sidebar state.
                bot.main_session = existing.main_session.clone();
                bot.pinned = existing.pinned;
                bot.pinned_at = existing.pinned_at;
                let id = bot.id.clone();
                *existing = bot;
                return Ok(Some(id));
            } else {
                if !bot.id.is_empty() {
                    bail!("unknown bot")
                }
                if roster.bots.len() >= MAX_BOTS {
                    bail!("at most {MAX_BOTS} bots")
                }
                bot.id = format!("bot_{}", &uuid::Uuid::new_v4().simple().to_string()[..16]);
                bot.created_at = now;
                bot.pinned = false;
                bot.pinned_at = None;
                let id = bot.id.clone();
                roster.bots.push(bot);
                return Ok(Some(id));
            }
        }
        Change::Delete { id } => {
            let before = roster.bots.len();
            roster.bots.retain(|b| b.id != id);
            if roster.bots.len() == before {
                bail!("unknown bot")
            }
            roster.adopted.retain(|_, bot| *bot != id);
        }
        Change::SetMainSession { id, session } => {
            if session.as_ref().is_some_and(|s| !valid_id(&s.runtime) || s.session_id.is_empty() || s.session_id.len() > 160) {
                bail!("invalid main session")
            }
            let bot = roster.bots.iter_mut().find(|b| b.id == id).context("unknown bot")?;
            // Reject ephemeral process-scoped PTY handles (`gui:<pid>:<seq>`)
            // when a durable main session already exists, so an unbound blank
            // tab can never orphan a partner across engine restarts.
            let replaces_durable_with_ephemeral = session.as_ref().is_some_and(|next| {
                next.runtime == "gui" && is_ephemeral_gui_runtime_id(&next.session_id)
            }) && bot.main_session.as_ref().is_some_and(|prev| {
                !(prev.runtime == "gui" && is_ephemeral_gui_runtime_id(&prev.session_id))
            });
            if replaces_durable_with_ephemeral {
                return Ok(None);
            }
            bot.main_session = session;
            bot.updated_at = now;
        }
        Change::PrepareHome { id } => {
            // Rule files need the voice/connector documents: the caller
            // (`change_with_saved_id`) writes them right after this.
            let root = roster.root();
            let bot = roster.bots.iter().find(|b| b.id == id).context("unknown bot")?;
            let home = bot.ensure_workspace(&root)?;
            super::bot_prompt::repair_bot_skill_links(&home, &bot.skills);
        }
        Change::SetRoot { root } => {
            if root.as_deref().is_some_and(|r| !std::path::Path::new(r).is_absolute()) {
                bail!("bots folder must be an absolute path")
            }
            roster.root = root.filter(|r| !r.trim().is_empty());
        }
        Change::Adopt { session, id } => {
            if session.is_empty() || session.len() > 160 || !session.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b)) {
                bail!("invalid session")
            }
            match id {
                Some(id) if roster.bots.iter().any(|b| b.id == id) => {
                    ensure!(!roster.bots.iter().any(|bot| bot.main_session.as_ref().is_some_and(|main| main.session_id == session)),
                        "a partner main conversation cannot be adopted as a child");
                    roster.adopted.insert(session, id);
                }
                Some(_) => bail!("unknown bot"),
                None => {
                    roster.adopted.remove(&session);
                }
            }
        }
        Change::SetQuietHours { quiet_hours } => {
            if let Some(quiet) = &quiet_hours {
                quiet.validate()?;
            }
            roster.quiet_hours = quiet_hours;
        }
        Change::SetPinned { id, pinned } => {
            let newest = roster.bots.iter().filter_map(|bot| bot.pinned_at).max();
            let bot = roster.bots.iter_mut().find(|b| b.id == id).context("unknown bot")?;
            if bot.pinned != pinned {
                bot.pinned = pinned;
                bot.pinned_at = pinned.then(|| newest.map_or(now, |last| now.max(last.saturating_add(1))));
            }
        }
        Change::MarkNotificationsRead { .. } => unreachable!("notification state lives outside the roster"),
    }
    Ok(None)
}

pub(crate) fn require_explicit_id(id: &str) -> Result<()> {
    if id == "default" {
        bail!("the default bot has been removed; specify an explicit bot id");
    }
    Ok(())
}

/// A bot and the folder its own workspace lives in.
pub fn resolve(hub: &Hub, id: &str) -> Result<(Bot, PathBuf)> {
    require_explicit_id(id)?;
    let (_, roster) = roster(hub)?;
    let root = roster.root();
    let bot = roster.bots.into_iter().find(|b| b.id == id).context("unknown bot")?;
    Ok((bot, root))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bot(name: &str) -> Bot {
        serde_json::from_value(json!({"name":name,"backend_key":"claude","persona":"Reviews code."})).unwrap()
    }

    #[test]
    fn set_main_session_keeps_durable_pointer_against_ephemeral_gui_id() {
        let mut roster = Roster::default();
        apply(&mut roster, Change::Upsert { bot: bot("GM") }, 1).unwrap();
        let id = roster.bots[0].id.clone();
        assert!(is_ephemeral_gui_runtime_id("gui:56475:4"));
        assert!(!is_ephemeral_gui_runtime_id("gui:codex:01a22182"));
        assert!(!is_ephemeral_gui_runtime_id("session-abc"));

        let ephemeral = MainSession { runtime: "gui".into(), session_id: "gui:56475:4".into() };
        apply(&mut roster, Change::SetMainSession { id: id.clone(), session: Some(ephemeral.clone()) }, 2).unwrap();
        assert_eq!(roster.bots[0].main_session, Some(ephemeral.clone()), "brand new bot may accept initial handle");

        let dsh_main = MainSession { runtime: "dsh".into(), session_id: "session-6af171ad".into() };
        apply(&mut roster, Change::SetMainSession { id: id.clone(), session: Some(dsh_main.clone()) }, 3).unwrap();
        assert_eq!(roster.bots[0].main_session, Some(dsh_main.clone()));

        apply(&mut roster, Change::SetMainSession { id: id.clone(), session: Some(ephemeral) }, 4).unwrap();
        assert_eq!(roster.bots[0].main_session, Some(dsh_main.clone()), "ephemeral gui id must not clobber durable main");

        let durable_gui = MainSession { runtime: "gui".into(), session_id: "gui:antigravity:68896562".into() };
        apply(&mut roster, Change::SetMainSession { id: id.clone(), session: Some(durable_gui.clone()) }, 5).unwrap();
        assert_eq!(roster.bots[0].main_session, Some(durable_gui), "durable gui id is allowed");

        apply(&mut roster, Change::SetMainSession { id, session: None }, 6).unwrap();
        assert_eq!(roster.bots[0].main_session, None, "explicit clear is allowed");
    }

    #[test]
    fn profile_edits_keep_identity_and_the_main_session() {
        let mut roster = Roster::default();
        apply(&mut roster, Change::Upsert { bot: bot(" Kit ") }, 1).unwrap();
        apply(&mut roster, Change::Upsert { bot: bot("Rex") }, 2).unwrap();
        let kit = roster.bots[0].clone();
        assert_eq!(kit.name, "Kit");
        assert!(kit.id.starts_with("bot_"));
        let mut renamed = kit.clone();
        renamed.name = "Kit 2".into();
        apply(&mut roster, Change::Upsert { bot: renamed }, 3).unwrap();
        assert_eq!((roster.bots[0].created_at, roster.bots[0].updated_at), (1, 3));
        apply(&mut roster, Change::Delete { id: kit.id.clone() }, 4).unwrap();
        let rex = roster.bots[0].id.clone();
        let session = MainSession { runtime: "dsh".into(), session_id: "session-1".into() };
        apply(&mut roster, Change::SetMainSession { id: rex.clone(), session: Some(session.clone()) }, 6).unwrap();
        let mut edited = roster.bots[0].clone();
        edited.persona = "New persona".into();
        edited.main_session = None;
        apply(&mut roster, Change::Upsert { bot: edited }, 7).unwrap();
        assert_eq!(roster.bots[0].main_session, Some(session), "editing a profile keeps its conversation");
        assert!(apply(&mut roster, Change::SetMainSession { id: rex, session: Some(MainSession { runtime: "a b".into(), session_id: "x".into() }) }, 8).is_err());
        let mut forged = bot("Ghost");
        forged.id = "bot_forged".into();
        assert!(apply(&mut roster, Change::Upsert { bot: forged }, 6).is_err(), "callers cannot choose ids");
    }

    #[test]
    fn pin_order_survives_legacy_profiles_edits_and_retries() {
        let legacy = json!({
            "bots":[{"id":"kit","name":"Kit","backend_key":"claude"},{"id":"rex","name":"Rex","backend_key":"codex"}],
            "default_bot":"kit"
        });
        let mut roster: Roster = serde_json::from_value(legacy).unwrap();
        assert!(json!(roster).get("default_bot").is_none());
        assert!(!roster.bots[0].pinned);
        assert_eq!(roster.bots[0].pinned_at, None);
        let pin = |id: &str, pinned| Change::SetPinned { id: id.into(), pinned };
        apply(&mut roster, pin("kit", true), 10).unwrap();
        apply(&mut roster, pin("rex", true), 10).unwrap();
        apply(&mut roster, pin("kit", true), 12).unwrap();
        assert_eq!(roster.bots[1].pinned_at, Some(11));
        let mut edited = bot("Editable");
        edited.id = "kit".into();
        apply(&mut roster, Change::Upsert { bot: edited }, 13).unwrap();
        assert!(roster.bots[0].pinned);
        assert_eq!(roster.bots[0].pinned_at, Some(10));
        apply(&mut roster, pin("kit", false), 14).unwrap();
        assert!(!roster.bots[0].pinned);
        assert_eq!(roster.bots[0].pinned_at, None);
        assert!(apply(&mut roster, pin("missing", true), 15).is_err());
    }

    #[test]
    fn invalid_bots_are_rejected() {
        let mut roster = Roster::default();
        for patch in [json!({"name":""}), json!({"permission_ceiling":"root"}), json!({"default_cwd":"relative"}), json!({"default_cwd":"/repo\ninvalid"}), json!({"backend_key":"a b"})] {
            let mut value = serde_json::to_value(bot("Kit")).unwrap();
            for (k, v) in patch.as_object().unwrap() {
                value[k] = v.clone();
            }
            let candidate: Bot = serde_json::from_value(value).unwrap();
            assert!(apply(&mut roster, Change::Upsert { bot: candidate }, 1).is_err(), "{patch}");
        }
    }

    #[test]
    fn bots_default_to_their_own_folder_under_a_movable_root() {
        let mut roster = Roster::default();
        apply(&mut roster, Change::Upsert { bot: bot("Kit") }, 1).unwrap();
        let kit = roster.bots[0].clone();
        assert_eq!(kit.workspace(&roster.root()), default_root().join(&kit.id));
        let custom_root = std::env::temp_dir().join("data-bots");
        apply(&mut roster, Change::SetRoot { root: Some(custom_root.to_string_lossy().into_owned()) }, 2).unwrap();
        assert_eq!(kit.workspace(&roster.root()), custom_root.join(&kit.id));
        assert!(apply(&mut roster, Change::SetRoot { root: Some("relative".into()) }, 3).is_err());
        let mut pinned = kit.clone();
        let chosen = std::env::temp_dir().join("work-repo");
        pinned.default_cwd = Some(chosen.to_string_lossy().into_owned());
        assert_eq!(pinned.workspace(&roster.root()), custom_root.join(&kit.id), "the main conversation always runs in the home");
        assert_eq!(pinned.task_workspace(&roster.root()), chosen, "a legacy default_cwd still backs task runs");
        assert_eq!(kit.task_workspace(&roster.root()), custom_root.join(&kit.id));
        assert_eq!(pinned.authorized_workspaces().collect::<Vec<_>>(), vec![chosen.to_str().unwrap()], "and stays an associated project");
    }

    #[test]
    fn default_cwd_is_legacy_read_only_and_workspaces_are_kept() {
        let root = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let project_str = project.path().to_string_lossy().into_owned();
        let mut roster = Roster { root: Some(root.path().to_string_lossy().into_owned()), ..Roster::default() };

        // A new bot cannot start with a project as its default_cwd.
        let mut fresh = bot("Kit");
        fresh.default_cwd = Some(project_str.clone());
        let error = apply(&mut roster, Change::Upsert { bot: fresh }, 1).unwrap_err().to_string();
        assert!(error.contains("botHome") && error.contains("workspaces"), "{error}");
        assert!(roster.bots.is_empty());

        // Old rosters with a project default_cwd still parse and keep it on edits.
        let legacy: Roster = serde_json::from_value(json!({
            "root": root.path(),
            "bots": [{"id":"bot_old","name":"Old","backend_key":"claude","default_cwd":project_str,"workspaces":[other.path()]}]
        })).unwrap();
        roster = legacy;
        let mut renamed = roster.bots[0].clone();
        renamed.name = "Old 2".into();
        apply(&mut roster, Change::Upsert { bot: renamed.clone() }, 2).unwrap();
        assert_eq!(roster.bots[0].default_cwd.as_deref(), Some(project_str.as_str()), "legacy value is kept");
        assert_eq!(roster.bots[0].workspaces.len(), 1, "associated workspaces are kept");
        assert_eq!(roster.bots[0].workspace(&roster.root()), root.path().join("bot_old"));

        // Moving it to another project is refused; the roster is unchanged.
        let mut moved = roster.bots[0].clone();
        moved.default_cwd = Some(other.path().to_string_lossy().into_owned());
        assert!(apply(&mut roster, Change::Upsert { bot: moved }, 3).is_err());
        assert_eq!(roster.bots[0].default_cwd.as_deref(), Some(project_str.as_str()));

        // Pointing it at the bot home, or clearing it, drops the legacy value.
        let mut home = roster.bots[0].clone();
        home.default_cwd = Some(root.path().join("bot_old").to_string_lossy().into_owned());
        apply(&mut roster, Change::Upsert { bot: home }, 4).unwrap();
        assert_eq!(roster.bots[0].default_cwd, None);
        assert_eq!(roster.bots[0].workspaces.len(), 1);
        let mut again = roster.bots[0].clone();
        again.default_cwd = Some(project_str.clone());
        assert!(apply(&mut roster, Change::Upsert { bot: again }, 5).is_err(), "once cleared it cannot come back");

        // Projects are associated through workspaces instead.
        let mut associated = roster.bots[0].clone();
        associated.workspaces.push(project_str.clone());
        apply(&mut roster, Change::Upsert { bot: associated }, 6).unwrap();
        assert_eq!(roster.bots[0].workspaces.len(), 2);
    }

    #[tokio::test]
    async fn partial_upsert_omitting_default_cwd_preserves_legacy_value_until_explicit_null() {
        let store_dir = tempfile::tempdir().unwrap();
        let bots_root = tempfile::tempdir().unwrap();
        let legacy_project = tempfile::tempdir().unwrap();
        let legacy_str = legacy_project.path().canonicalize().unwrap().to_string_lossy().into_owned();

        let ctx = crate::build_test_ctx(kode_core::config::Config::default(), "fixture-admin".into());
        let hub = Hub::open(
            super::super::Config {
                node_id: "local".into(),
                database: store_dir.path().join("control.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();

        // Seed a legacy roster where bot_old still carries a legacy default_cwd.
        let seeded = json!({
            "root": bots_root.path(),
            "bots": [{
                "id": "bot_old",
                "name": "Legacy Partner",
                "backend_key": "claude",
                "persona": "v1",
                "default_cwd": legacy_str
            }]
        });
        hub.store.save_documents(vec![(DOCUMENT, 0, seeded)]).unwrap();

        // 1. Partial upsert WITHOUT `default_cwd` key must preserve the legacy value.
        let omitted_res = change_request(
            &hub,
            json!({
                "action": "upsert",
                "bot": {
                    "id": "bot_old",
                    "name": "Legacy Partner Renamed",
                    "backend_key": "claude",
                    "persona": "v2"
                }
            }),
        )
        .await
        .unwrap();
        let updated = omitted_res.roster.bots.iter().find(|b| b.id == "bot_old").unwrap();
        assert_eq!(updated.name, "Legacy Partner Renamed");
        assert_eq!(
            updated.default_cwd.as_deref(),
            Some(legacy_str.as_str()),
            "omitting default_cwd in partial upsert must preserve existing legacy default_cwd"
        );

        // 2. Explicit `"default_cwd": null` clears the legacy value.
        let cleared_res = change_request(
            &hub,
            json!({
                "action": "upsert",
                "bot": {
                    "id": "bot_old",
                    "name": "Legacy Partner Renamed",
                    "backend_key": "claude",
                    "persona": "v3",
                    "default_cwd": null
                }
            }),
        )
        .await
        .unwrap();
        let cleared = cleared_res.roster.bots.iter().find(|b| b.id == "bot_old").unwrap();
        assert_eq!(cleared.default_cwd, None, "explicit null clears legacy default_cwd");
    }

    #[test]
    fn sessions_are_adopted_by_existing_bots_and_released_with_them() {
        let mut roster = Roster::default();
        apply(&mut roster, Change::Upsert { bot: serde_json::from_value(json!({"name":"Kit","backend_key":"claude"})).unwrap() }, 1).unwrap();
        let kit = roster.bots[0].id.clone();
        apply(&mut roster, Change::Adopt { session: "session-1".into(), id: Some(kit.clone()) }, 2).unwrap();
        assert_eq!(roster.adopted.get("session-1"), Some(&kit));
        assert!(apply(&mut roster, Change::Adopt { session: "session-2".into(), id: Some("nobody".into()) }, 3).is_err());
        assert!(apply(&mut roster, Change::Adopt { session: "../x y".into(), id: Some(kit.clone()) }, 3).is_err());
        apply(&mut roster, Change::Delete { id: kit }, 4).unwrap();
        assert!(roster.adopted.is_empty(), "a deleted bot leaves its sessions unfiled");
    }

    #[test]
    fn permission_never_exceeds_the_ceiling() {
        assert_eq!(effective_permission(None, "plan").unwrap(), "plan");
        assert_eq!(effective_permission(None, "bypassPermissions").unwrap(), "default");
        assert_eq!(effective_permission(Some("bypass"), "bypassPermissions").unwrap(), "bypassPermissions");
        assert_eq!(effective_permission(Some("plan"), "acceptEdits").unwrap(), "plan");
        assert!(effective_permission(Some("acceptEdits"), "default").is_err());
        assert!(effective_permission(Some("sudo"), "bypassPermissions").is_err());
    }

    #[test]
    fn extensions_see_identity_but_not_the_persona() {
        let mut kit = bot("Kit");
        kit.id = "bot_kit".into();
        kit.banner = Some("preset:aurora".into());
        let public = kit.public();
        assert_eq!(public["memory_scope"], "bot:bot_kit");
        assert_eq!(public["banner"], "preset:aurora");
        assert!(public.get("persona").is_none());
        assert!(kit.persona_prompt().contains("Reviews code.") && kit.persona_prompt().contains("bot:bot_kit"));
    }

    #[test]
    fn profile_and_skills_are_optional_and_validated() {
        let old: Bot = serde_json::from_value(json!({"name":"Kit","backend_key":"claude"})).unwrap();
        assert!(old.skills.is_empty() && old.tagline.is_none());
        assert!(serde_json::to_value(&old).unwrap().get("skills").is_none(), "older readers still parse new writes");
        let mut roster = Roster::default();
        let skill = |slug: &str| json!({"slug": slug, "source": "skillhub", "name": "Review"});
        let mut kit = bot("Kit");
        kit.tagline = Some("Reviews every PR".into());
        kit.skills = vec![serde_json::from_value(skill("code-review")).unwrap()];
        apply(&mut roster, Change::Upsert { bot: kit.clone() }, 1).unwrap();
        assert_eq!(roster.bots[0].public()["skills"], json!(["code-review"]));
        for bad in [skill("../x"), skill(".hidden"), json!({"slug":"x","source":"web","name":"X"}), json!({"slug":"x","source":"local","name":" "})] {
            let mut candidate = kit.clone();
            candidate.skills = vec![serde_json::from_value(bad.clone()).unwrap()];
            assert!(apply(&mut Roster::default(), Change::Upsert { bot: candidate }, 1).is_err(), "{bad}");
        }
        let mut twice = kit.clone();
        twice.skills.push(twice.skills[0].clone());
        assert!(apply(&mut Roster::default(), Change::Upsert { bot: twice }, 1).is_err(), "duplicate slug");
        let mut long = kit;
        long.tagline = Some("x".repeat(121));
        assert!(apply(&mut Roster::default(), Change::Upsert { bot: long }, 1).is_err());
    }

    #[test]
    fn quiet_hours_cross_midnight_and_outbound_is_checked() {
        let night = QuietHours { start: "22:00".into(), end: "08:00".into() };
        assert!(night.contains(23 * 60) && night.contains(7 * 60 + 59) && !night.contains(8 * 60) && !night.contains(12 * 60));
        let lunch = QuietHours { start: "12:00".into(), end: "13:30".into() };
        assert!(lunch.contains(12 * 60 + 30) && !lunch.contains(13 * 60 + 30));
        let mut roster = Roster::default();
        apply(&mut roster, Change::SetQuietHours { quiet_hours: Some(night.clone()) }, 1).unwrap();
        assert_eq!(roster.quiet_hours, Some(night));
        for bad in [("9:00", "10:00"), ("22:00", "22:00"), ("24:00", "08:00")] {
            assert!(apply(&mut roster, Change::SetQuietHours { quiet_hours: Some(QuietHours { start: bad.0.into(), end: bad.1.into() }) }, 2).is_err(), "{bad:?}");
        }
        let mut kit = bot("Kit");
        kit.outbound = Some("draft".into());
        apply(&mut roster, Change::Upsert { bot: kit.clone() }, 3).unwrap();
        kit.outbound = Some("yolo".into());
        assert!(apply(&mut Roster::default(), Change::Upsert { bot: kit }, 3).is_err());
    }

    #[test]
    fn old_bot_documents_parse_without_policies() {
        let old: Bot = serde_json::from_value(json!({"name":"Kit","backend_key":"claude"})).unwrap();
        assert_eq!(old.policies, Vec::new());
        let value = serde_json::to_value(&old).unwrap();
        assert!(value.get("policies").is_none(), "older readers still see the old shape");
        assert_eq!(serde_json::from_value::<Bot>(value).unwrap(), old);
    }

    #[test]
    fn device_policies_round_trip_and_are_validated() {
        let rule = json!({"node_pattern":"node-*","workspace_pattern":"/work/*","permission_ceiling":"plan","require_approval_ops":["handoff"],"step_up":"palmx"});
        let mut kit = bot("Kit");
        kit.policies = vec![serde_json::from_value(rule.clone()).unwrap()];
        let value = serde_json::to_value(&kit).unwrap();
        assert_eq!(value["policies"][0]["step_up"], "palmx");
        assert_eq!(serde_json::from_value::<Bot>(value).unwrap(), kit);
        let mut roster = Roster::default();
        apply(&mut roster, Change::Upsert { bot: kit.clone() }, 1).unwrap();
        assert_eq!(roster.bots[0].policies.len(), 1);
        assert!(kit.public().get("policies").is_none(), "policy table stays internal");
        for bad in [
            json!({"permission_ceiling":"root"}),
            json!({"step_up":""}),
            json!({"step_up":"x".repeat(129)}),
            json!({"require_approval_ops":vec!["op"; MAX_POLICY_OPS + 1]}),
            json!({"require_approval_ops":[""]}),
            json!({"workspace_pattern":"x".repeat(MAX_POLICY_PATTERN_BYTES + 1)}),
            json!({"node_pattern":"node\nname"}),
        ] {
            let mut patched = rule.clone();
            for (k, v) in bad.as_object().unwrap() {
                patched[k] = v.clone();
            }
            let mut candidate = kit.clone();
            candidate.policies = vec![serde_json::from_value(patched.clone()).unwrap()];
            assert!(apply(&mut Roster::default(), Change::Upsert { bot: candidate }, 1).is_err(), "{bad}");
        }
        let mut many = kit.clone();
        many.policies = vec![serde_json::from_value(rule).unwrap(); MAX_POLICIES + 1];
        assert!(apply(&mut Roster::default(), Change::Upsert { bot: many }, 1).is_err());
    }

    #[test]
    fn banner_is_validated_and_persisted() {
        let mut roster = Roster::default();
        let mut kit = bot("Kit");
        kit.banner = Some("color:#5865f2".into());
        apply(&mut roster, Change::Upsert { bot: kit }, 1).unwrap();
        assert_eq!(roster.bots[0].banner.as_deref(), Some("color:#5865f2"));
        let mut bad = bot("Bad");
        bad.banner = Some("line1\nline2".into());
        assert!(apply(&mut roster, Change::Upsert { bot: bad }, 2).is_err());
        let mut huge = bot("Huge");
        huge.banner = Some("x".repeat(300));
        assert!(apply(&mut roster, Change::Upsert { bot: huge }, 3).is_err());
    }
}

/// Use the same scheduler configuration as the Workbench watches endpoint.
pub fn schedule_watches(hub: &Hub, body: Option<Value>) -> Result<Value> {
    use super::ext::watches;
    match body {
        Some(body) => watches::apply_change(hub, serde_json::from_value(body)?)
            .map_err(|error| anyhow::anyhow!("{}", error.1)),
        None => watches::view(hub, None),
    }
}


#[cfg(test)]
#[test]
fn bot_skill_inheritance_round_trips() {
    let legacy = json!({"slug":"demo","source":"local","name":"Demo"});
    assert!(!serde_json::from_value::<BotSkill>(legacy.clone()).unwrap().inherit_to_children);
    for key in ["inheritToChildren", "inherit_to_children"] {
        let mut input = legacy.clone();
        input[key] = json!(true);
        let skill = serde_json::from_value::<BotSkill>(input).unwrap();
        let saved = serde_json::to_value(&skill).unwrap();
        assert_eq!(saved["inheritToChildren"], true);
        assert_eq!(serde_json::from_value::<BotSkill>(saved).unwrap(), skill);
    }
}
