use super::{bots, session_visibility, Hub};
use crate::scan_cache::ScanCache;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, OnceLock, Weak},
    time::Duration,
};

#[derive(Default)]
pub(super) struct Directory {
    roster: bots::Roster,
    store: Weak<super::Store>,
    agents: OnceLock<Value>,
    parents: HashMap<String, String>,
    local_child_activity: HashMap<String, u64>,
    sessions: HashMap<String, Arc<Value>>,
    worktrees: Vec<(String, String)>,
}

type Scopes = HashMap<String, Option<String>>;
type Revision = (u64, u64, [u64; 7]);

#[derive(Default)]
pub(super) struct Routing {
    directory: Arc<Directory>,
    root: PathBuf,
    /// The PA main session keeps a fixed `bot:pa` memory identity instead of
    /// inheriting a project scope from whichever `pa_cwd` is active.
    pa_main_session: Option<String>,
    projects: parking_lot::Mutex<HashMap<String, Option<String>>>,
    scopes: OnceLock<Scopes>,
    migration: OnceLock<u64>,
}

#[derive(serde::Serialize)]
pub(super) struct InferredWorkspace {
    pub path: String,
    pub source_count: usize,
    pub last_active_at: u64,
    pub project_scope: Option<String>,
}

impl std::ops::Deref for Routing {
    type Target = Directory;
    fn deref(&self) -> &Directory {
        &self.directory
    }
}

fn revision(hub: &Hub) -> Option<Revision> {
    let ctx = hub.ctx.upgrade()?;
    let mut revisions = [0; 7];
    for (slot, key) in revisions.iter_mut().zip([
        "bots", "agents", "session-index", "workspaces", super::session_tree::DOCUMENT, "worktree-ledger", "pa-local",
    ]) {
        *slot = hub.store.document_revision(key).ok()?;
    }
    Some((ctx.runtimes.identity_key(), ctx.runtimes.generation(), revisions))
}

fn slug(path: &str) -> Option<&str> {
    Path::new(path).file_name()?.to_str()
}

fn project(root: &Path, path: &str) -> Option<String> {
    let path = Path::new(path);
    kode_memory::runtime_context::project_scope(root, path)
        .unwrap_or_else(|error| {
            tracing::warn!(%error, "Workspace identity unavailable, using shared memory only");
            None
        })?
        .strip_prefix("project:")
        .map(str::to_owned)
}

impl Directory {
    fn bind_local_child_alias(&mut self, child: &str, public_id: &str) {
        // The tree can retain a messaging principal that is absent from the
        // current runtime's aliases, even though its public ID still resolves.
        if let Some(dto) = self.sessions.get(public_id).cloned() {
            self.sessions.entry(child.to_owned()).or_insert(dto);
        }
    }

    fn agent_catalog(&self) -> &Value {
        self.agents.get_or_init(|| {
            let Some(store) = self.store.upgrade() else { return Value::Null };
            let mut document = store.document("agents").unwrap_or_default();
            let Some(fields) = document["value"].as_object_mut() else { return Value::Null };
            fields.retain(|key, _| matches!(key.as_str(), "profiles" | "desktop_ids"));
            document["value"].take()
        })
    }

    fn build(hub: &Hub) -> Self {
        let bots = hub.store.document("bots").unwrap_or_default();
        let roster = serde_json::from_value(bots["value"].clone()).unwrap_or_default();
        let tree = hub
            .store
            .document(super::session_tree::DOCUMENT)
            .unwrap_or_default();
        let mut routing = Self {
            roster,
            store: Arc::downgrade(&hub.store),
            agents: OnceLock::new(),
            parents: HashMap::new(),
            local_child_activity: HashMap::new(),
            sessions: HashMap::new(),
            worktrees: super::worktrees::memory_worktree_paths(hub),
        };
        if let Some(ctx) = hub.ctx.upgrade() {
            // Cold aliases are required for legacy memory ownership. Only project
            // routing fields, never transcript previews or artwork.
            let mut snapshots: Vec<_> = ctx.runtimes.shared_identities().iter().map(|row| {
                let mut dto = json!({});
                for field in ["id","runtime","runtime_session_id","session_uuid","native_thread_id",
                    "pa_main","backend_key","cwd","execution_cwd","status","bot_id","bot_kind","agent_id","last_active_at","updated_at","dsh_activity"] {
                    if let Some(value) = row["dto"].get(field) { dto[field] = value.clone(); }
                }
                json!({"local_id":row["local_id"],"dto":dto})
            }).collect();
            let index = hub.store.shared_document("session-index").unwrap_or_default();
            let workspaces = hub.store.shared_document("workspaces").unwrap_or_default();
            session_visibility::project_mobile_workspaces(&mut snapshots, &workspaces, &index);
            let main_aliases = session_visibility::main_aliases_for(&ctx, &bots, &index);
            let keys = session_visibility::project_session_identity(
                &mut snapshots, &bots, &index, &Value::Null, None, &main_aliases,
            );
            let mut direct = HashMap::new();
            for (mut snapshot, aliases) in snapshots.into_iter().zip(keys) {
                let mut dto = snapshot["dto"].take();
                let canonical = dto["runtime_session_id"]
                    .as_str()
                    .or_else(|| aliases.first().map(String::as_str))
                    .unwrap_or_default()
                    .to_owned();
                if let Some(fields) = dto.as_object_mut() {
                    fields.retain(|key, _| matches!(key.as_str(),
                        "pa_main" | "id" | "runtime_session_id" | "bot_id" | "bot_kind" | "cwd" | "execution_cwd" | "status" | "last_active_at" | "updated_at" | "dsh_activity"));
                }
                if dto["id"].is_null() && snapshot["local_id"].is_u64() {
                    dto["id"] = snapshot["local_id"].clone();
                }
                let dto = Arc::new(dto);
                if let Some(id) = dto["id"].as_u64().or_else(|| snapshot["local_id"].as_u64()) {
                    direct.insert(id.to_string(), Arc::clone(&dto));
                    direct.insert(format!("kode:runtime:gui:{id}"), Arc::clone(&dto));
                }
                for alias in aliases {
                    let entry = routing.sessions.entry(alias).or_insert_with(|| dto.clone());
                    if dto["bot_kind"] == "main" {
                        *entry = dto.clone();
                    }
                }
                if !canonical.is_empty() {
                    direct.insert(canonical, dto);
                }
            }
            // Expanded aliases can be shared with an exited runtime. A
            // concrete caller ID must always resolve to its own snapshot.
            routing.sessions.extend(direct);
        }
        for (child, row) in tree["value"]["links"].as_object().into_iter().flatten() {
            let Some(parent) = row["parent"].as_str() else {
                continue;
            };
            let parent = row["parent_id"]
                .as_u64()
                .map(|id| id.to_string())
                .filter(|id| {
                    !routing.sessions.contains_key(parent) && routing.sessions.contains_key(id)
                })
                .unwrap_or_else(|| parent.to_owned());
            routing.parents.insert(child.clone(), parent.clone());
            if row["child_node_id"].is_null() {
                routing.local_child_activity.insert(child.clone(), row["created"].as_u64().unwrap_or(0));
            }
            if let Some(id) = row["child_id"]
                .as_u64()
                .filter(|_| row["child_node_id"].is_null())
            {
                let id = id.to_string();
                routing.bind_local_child_alias(child, &id);
                routing.parents.entry(id).or_insert(parent);
            }
        }
        let aliases: Vec<_> = routing
            .sessions
            .iter()
            .filter_map(|(key, dto)| {
                let parent = routing.parents.get(key)?;
                Some((
                    dto["runtime_session_id"].as_str()?.to_owned(),
                    parent.clone(),
                ))
            })
            .collect();
        for (canonical, parent) in aliases {
            routing.parents.entry(canonical).or_insert(parent);
        }
        routing
    }
}

impl Routing {
    pub fn new(hub: &Hub, root: &Path) -> Self {
        static CACHE: LazyLock<ScanCache<Revision, Directory>> =
            LazyLock::new(|| ScanCache::new(Duration::from_secs(30), 4));
        let directory = match revision(hub) {
            Some(key) => CACHE.get_or_init(key, || Directory::build(hub)),
            None => Arc::new(Directory::build(hub)),
        };
        // Agent requests must see new .kode-memory-scope and git boundaries
        // immediately, even without a publication. Cache only within a request.
        Self {
            directory,
            root: root.to_owned(),
            pa_main_session: hub.ctx.upgrade().and_then(|ctx| super::pa_local::active_session_id(&ctx)),
            ..Default::default()
        }
    }

    /// PA's own conversation is not a project session. Its session id may be
    /// a local id or a runtime alias, so compare the canonical form too.
    fn is_pa_main(&self, source: &str) -> bool {
        self.sessions.get(source).is_some_and(|dto| dto["pa_main"] == true) || self.pa_main_session.as_deref().is_some_and(|id| {
            id == source || self.canonical_session(id) == self.canonical_session(source)
        })
    }

    pub fn for_owner(hub: &Hub, root: &Path) -> Arc<Self> {
        static CACHE: LazyLock<ScanCache<(Revision, PathBuf), Routing>> =
            LazyLock::new(|| ScanCache::new(Duration::from_secs(5), 2));
        match revision(hub) {
            Some(key) => CACHE.get_or_init((key, root.to_owned()), || Self::new(hub, root)),
            None => Arc::new(Self::new(hub, root)),
        }
    }

    fn project(&self, path: &str) -> Option<String> {
        // Owner scans and alias construction also pass through here.
        if self.is_bot_home(path) {
            return None;
        }
        self.projects.lock().entry(path.to_owned())
            .or_insert_with(|| project(&self.root, path)).clone()
    }

    fn is_bot_home(&self, path: &str) -> bool {
        let root = self.roster.root();
        self.roster.bots.iter().any(|bot| Path::new(path).starts_with(bot.home(&root)))
    }

    fn aliases(&self) -> &Scopes {
        self.scopes.get_or_init(|| self.build_aliases())
    }

    fn build_aliases(&self) -> Scopes {
        let mut scopes = Scopes::new();
        for dto in self.sessions.values() {
            let Some(old) = dto["execution_cwd"]
                .as_str()
                .or_else(|| dto["cwd"].as_str())
                .and_then(|path| Path::new(path).file_name()?.to_str())
            else {
                continue;
            };
            // A suffixed slug belongs to a different checkout. Never migrate
            // the original project's facts by treating it as a worktree alias.
            if dto["cwd"].as_str().and_then(slug) == Some(old) {
                continue;
            }
            let scope = dto["cwd"].as_str().and_then(|path| self.project(path))
                .filter(|name| name != old)
                .map(|name| format!("project:{name}"));
            let Some(scope) = scope else { continue };
            Self::add_scope_alias(&mut scopes, old, scope);
        }
        for (checkout, primary) in &self.worktrees {
            if let (Some(old), Some(new)) = (slug(checkout), self.project(primary)) {
                Self::add_scope_alias(&mut scopes, old, format!("project:{new}"));
            }
        }
        if scopes.is_empty() {
            return scopes;
        }
        // An execution directory name can also be another project's slug.
        // Never move that project's facts merely because a session used it.
        let verified = kode_memory::runtime_context::project_identity::verified_project_aliases(&self.root)
            .unwrap_or_default();
        scopes.retain(|from, to| {
            verified.iter().any(|(alias, target)| alias == from && to.as_ref() == Some(target))
        });
        scopes
    }

    /// Only owner-side reconciliation needs to move historical records. A
    /// repeated refresh with the same session lineage must not scan the vault.
    pub fn migration_key(&self) -> u64 {
        *self.migration.get_or_init(|| self.compute_migration_key())
    }

    fn compute_migration_key(&self) -> u64 {
        use std::hash::{DefaultHasher, Hash, Hasher};
        // Register all project anchors before validating legacy aliases.
        for dto in self.sessions.values() {
            if let Some(path) = dto["cwd"].as_str() {
                self.project(path);
            }
        }
        let mut keys = self.sessions.keys().chain(self.parents.keys())
            .chain(self.roster.adopted.keys()).chain(self.aliases().keys()).collect::<Vec<_>>();
        keys.sort_unstable();
        keys.dedup();
        let mut hash = DefaultHasher::new();
        for key in keys {
            key.hash(&mut hash);
            self.resolve(key).hash(&mut hash);
            self.aliases().get(key).hash(&mut hash);
        }
        hash.finish()
    }

    pub fn local_session_id(&self, source: &str) -> Option<u64> {
        self.sessions.get(source)?["id"].as_u64()
    }

    pub fn session_workspace(&self, source: &str) -> Option<&str> {
        self.sessions.get(source)?["cwd"].as_str()
    }

    fn inferable_path(&self, path: &Path) -> bool {
        path.to_str().is_some_and(|path| !self.is_bot_home(path))
            && !path.starts_with("/tmp")
            && !path.starts_with("/private/tmp")
            && !path.starts_with("/private/var/folders")
            && !path.starts_with(std::env::temp_dir())
            && !path.components().any(|part| {
                let part = part.as_os_str().to_string_lossy();
                part == ".builder" || part.starts_with("bot_")
            })
    }

    pub fn inferred_workspaces(&self, bot: &bots::Bot) -> Vec<InferredWorkspace> {
        self.observed_workspaces(bot, false)
    }

    fn observed_workspaces(&self, bot: &bots::Bot, include_configured: bool) -> Vec<InferredWorkspace> {
        use kode_memory::runtime_context::project_identity::registered_boundary;

        if !bot.auto_workspace_binding {
            return Vec::new();
        }
        let cutoff = crate::now_ms().saturating_sub(30 * 24 * 60 * 60 * 1000);
        let configured = bot.authorized_workspaces().filter(|_| !include_configured);
        let excluded: Vec<_> = configured
            .chain(bot.dismissed_workspaces.iter().map(String::as_str))
            .filter_map(|path| std::fs::canonicalize(path).ok())
            .collect();
        let excluded_boundaries: Vec<_> = excluded.iter()
            .filter_map(|path| registered_boundary(&self.root, path).ok().flatten())
            .map(|(anchor, _)| anchor)
            .collect();
        let mut grouped: HashMap<String, InferredWorkspace> = HashMap::new();
        let mut seen = std::collections::HashSet::new();
        for (key, created) in &self.local_child_activity {
            let Some(row) = self.sessions.get(key) else { continue };
            let active = row["last_active_at"].as_u64().unwrap_or(0)
                .max(row["dsh_activity"]["last_active_at"].as_u64().unwrap_or(0))
                .max(row["updated_at"].as_u64().unwrap_or(0)).max(*created);
            if active < cutoff && !matches!(row["status"].as_str(), Some("idle" | "busy" | "running")) {
                continue;
            }
            // Use persisted local delegation ancestry. A separate owned or
            // adopted session in the chain is a boundary.
            let mut current = key.as_str();
            let mut lineage = std::collections::HashSet::new();
            let owned = loop {
                let canonical = self.canonical_session(current);
                if !lineage.insert(canonical) {
                    break false;
                }
                let roster_owner = self.bot(current).or_else(|| self.bot(canonical));
                let declared = self.sessions.get(current).and_then(|dto| dto["bot_id"].as_str());
                if roster_owner.is_some_and(|owner| owner.id != bot.id)
                    || declared.is_some_and(|id| id != bot.id)
                {
                    break false;
                }
                match self.session_parent(current) {
                    Some(parent) => current = parent,
                    None => break roster_owner.is_some(),
                }
            };
            if !owned || !seen.insert(self.canonical_session(key)) {
                continue;
            }
            let Some(raw) = row["cwd"].as_str() else { continue };
            if !self.inferable_path(Path::new(raw)) {
                continue;
            }
            if let Some(execution) = row["execution_cwd"].as_str() {
                if !self.inferable_path(Path::new(execution))
                    || !std::fs::canonicalize(execution).is_ok_and(|path| path.is_dir() && self.inferable_path(&path))
                {
                    continue;
                }
            }
            let Ok(path) = std::fs::canonicalize(raw) else { continue };
            let Some(name) = path.to_str() else { continue };
            if !path.is_dir() || excluded.contains(&path) || !self.inferable_path(&path) {
                continue;
            }
            let boundary = registered_boundary(&self.root, &path).ok().flatten();
            if boundary.as_ref().is_some_and(|(anchor, _)| {
                excluded_boundaries.contains(anchor) || !self.inferable_path(anchor)
            }) {
                continue;
            }
            let entry = grouped.entry(name.to_owned()).or_insert_with(|| InferredWorkspace {
                path: name.into(),
                source_count: 0,
                last_active_at: 0,
                project_scope: boundary.map(|(_, scope)| scope).filter(|scope| scope.starts_with("project:")),
            });
            entry.source_count += 1;
            entry.last_active_at = entry.last_active_at.max(active);
        }
        let mut workspaces: Vec<_> = grouped.into_values().collect();
        workspaces.sort_by(|a, b| b.last_active_at.cmp(&a.last_active_at).then_with(|| a.path.cmp(&b.path)));
        workspaces
    }

    /// A write preference must never change ownership migration or the
    /// project's allowed scopes. Keep resolve() independent of preferences.
    pub fn identity(&self, source: &str, bot: Option<&bots::Bot>) -> kode_memory::mcp_server::AgentIdentity {
        self.identity_with_inheritance(source, bot, bot.is_some() && kode_memory::runtime_context::memory_workspace_inheritance())
    }

    fn identity_with_inheritance(&self, source: &str, bot: Option<&bots::Bot>, enabled: bool) -> kode_memory::mcp_server::AgentIdentity {
        let (author, inherited) = self.resolve(source);
        let project_scope = inherited.filter(|scope| scope.starts_with("project:"));
        let bot_scope = bot.map(bots::Bot::memory_scope);
        let author = bot_scope.clone().unwrap_or(author);
        // Recent local use is independent of the preference to inherit
        // every configured workspace, including ones the bot has never used.
        let inferred: std::collections::BTreeSet<_> = bot.into_iter()
            .flat_map(|bot| self.observed_workspaces(bot, true))
            .filter_map(|workspace| workspace.project_scope)
            .collect();
        let inferred_default = inferred.first()
            .filter(|_| project_scope.is_none() && inferred.len() == 1)
            .cloned();
        let project_scope = project_scope.or(inferred_default);
        let default_scope = match bot.and_then(|b| b.memory.as_ref()?.default_scope.as_deref()) {
            Some("bot") => bot_scope.clone(),
            Some("shared") => None,
            Some("project") => project_scope.clone().or_else(|| bot_scope.clone()),
            _ => project_scope.clone().or_else(|| bot_scope.clone()),
        };
        let mut authorized_scopes = Vec::new();
        if let Some(bot) = bot.filter(|_| enabled) {
            for raw in bot.authorized_workspaces().filter(|p| !self.is_bot_home(p)) {
                let Ok(paths) = bots::normalize_workspaces(vec![raw.to_owned()]) else { continue };
                let Some(path) = paths.first().filter(|p| !self.is_bot_home(p)) else { continue };
                if let Ok(Some(scope)) = kode_memory::runtime_context::project_identity::registered_scope(
                    &self.root, Path::new(path),
                ) {
                    if scope.starts_with("project:") && !authorized_scopes.contains(&scope) {
                        authorized_scopes.push(scope);
                    }
                }
            }
        }
        for scope in inferred {
            if !authorized_scopes.contains(&scope) {
                authorized_scopes.push(scope);
            }
        }
        let mut identity = kode_memory::mcp_server::AgentIdentity {
            authorized_scopes,
            author, default_scope, project_scope, bot_scope, session: source.into(), usage_session: None,
            record_usage: source != "owner",
        };
        if self.is_pa_main(source) {
            // The alter ego's habits belong to the PA partner, not to the
            // project directory that happened to be active when PA spoke.
            // `shared` stays in read/write scopes, so recall is cross-project.
            identity.author = "bot:pa".into();
            identity.default_scope = Some("bot:pa".into());
            identity.project_scope = None;
            identity.bot_scope = None;
            identity.authorized_scopes = self.store.upgrade().and_then(|store| {
                let profile = super::pa_local::routing_profile(&store)?;
                let doc = store.document("workspaces").ok()?;
                Some(self.pa_scopes(source, &profile, &doc["value"]))
            }).unwrap_or_default();
        }
        identity
    }

    pub(super) fn pa_scopes(&self, source: &str, profile: &kode_relay_protocol::PaCognitiveProfile, doc: &Value) -> Vec<String> {
        use super::pa_local::{is_incognito, private};
        let hidden = |id: &str, path: &str| self.session_aliases(id).iter()
            .any(|alias| is_incognito(alias) || private(profile, alias, alias, path));
        if hidden(source, self.session_workspace(source).unwrap_or("")) { return vec![]; }
        let mut scopes = std::collections::BTreeSet::new();
        let mut excluded = std::collections::HashSet::new();
        for (id, row) in &self.sessions {
            for path in ["cwd", "execution_cwd"].into_iter().filter_map(|key| row[key].as_str()) {
                if hidden(id, path) {
                    if let Ok(path) = Path::new(path).canonicalize() { excluded.insert(path); }
                }
            }
        }
        let inferred: Vec<_> = self.roster.bots.iter()
            .filter(|bot| source.strip_prefix("pa-fleet:") == Some(bot.id.as_str()))
            .flat_map(|bot| self.inferred_workspaces(bot)).collect();
        let paths = doc["global"]["workspaceIds"].as_array().into_iter().flatten()
            .filter_map(|id| doc["tables"]["workspaces"][id.as_str()?]["path"].as_str())
            .chain(self.roster.bots.iter().flat_map(|bot| bot.authorized_workspaces()))
            .chain(inferred.iter().map(|w| w.path.as_str()));
        for bot in &self.roster.bots {
            if bot.authorized_workspaces().any(|path| private(profile, "", "", path)
                || Path::new(path).canonicalize().is_ok_and(|p| excluded.contains(&p))) { continue; }
            if bot.main_session.as_ref().is_some_and(|main|
                hidden(&main.session_id, self.session_workspace(&main.session_id).unwrap_or(""))) { continue; }
            scopes.insert(format!("bot:{}", bot.id));
        }
        for path in paths {
            let Ok(real) = Path::new(path).canonicalize() else { continue };
            if excluded.contains(&real) || private(profile, "", "", path) || super::pa_home::internal_path(&real) { continue; }
            // Looking through a partner's workspace must never claim a project slug.
            if self.is_bot_home(path) { continue; }
            if let Ok(Some(scope)) = kode_memory::runtime_context::project_identity::registered_scope(&self.root, &real) {
                if scope.starts_with("project:") { scopes.insert(scope); }
            }
        }
        scopes.into_iter().collect()
    }

    pub fn session_bot(&self, source: &str) -> Option<&bots::Bot> {
        let (author, _) = self.resolve(source);
        self.bot(author.strip_prefix("bot:")?)
    }

    /// A legacy prompt can pass its own checkout basename. Map only that
    /// alias to the inherited scope, and let agent_tool reject foreign scopes.
    pub fn request_scope(&self, source: &str, scope: &str) -> String {
        let own_checkout = self.sessions.get(source).is_some_and(|row| {
            ["execution_cwd", "cwd"].iter().any(|key| row[*key].as_str().and_then(slug) == scope.strip_prefix("project:"))
        });
        if scope.starts_with("project:") && own_checkout {
            if let (_, Some(inherited)) = self.resolve(source) {
                return inherited;
            }
        }
        self.scope(scope)
    }

    fn add_scope_alias(scopes: &mut Scopes, old: &str, scope: String) {
        let key = format!("project:{old}");
        scopes
            .entry(key)
            .and_modify(|value| {
                if value.as_ref() != Some(&scope) {
                    *value = None;
                }
            })
            .or_insert(Some(scope));
    }

    pub fn session_aliases(&self, key: &str) -> Vec<String> {
        let canonical = self.canonical_session(key);
        let mut aliases = vec![key.to_owned(), canonical.to_owned()];
        if let Some(row) = self.sessions.get(key).or_else(|| self.sessions.get(canonical)) {
            if let Some(id) = row["id"].as_u64() {
                aliases.extend([id.to_string(), format!("kode:runtime:gui:{id}")]);
            }
        }
        aliases.sort();
        aliases.dedup();
        aliases
    }

    pub fn canonical_session<'a>(&'a self, key: &'a str) -> &'a str {
        self.sessions.get(key).and_then(|row| row["runtime_session_id"].as_str()).unwrap_or(key)
    }

    fn session_parent(&self, key: &str) -> Option<&String> {
        self.parents.get(key)
            .or_else(|| self.parents.get(self.canonical_session(key)))
            .or_else(|| self.sessions.get(key)?["id"].as_u64().and_then(|id| self.parents.get(&id.to_string())))
    }

    pub fn is_child(&self, key: &str) -> bool {
        self.session_parent(key).is_some()
            || matches!(self.sessions.get(key).and_then(|row| row["bot_kind"].as_str()), Some("subtask" | "helper" | "watch"))
    }

    // Check both before sampling and before enqueueing. This applies only
    // to automatic digests and does not change the child's recall scopes.
    pub fn digest_allowed(&self, key: &str, report_sources: &[String]) -> bool {
        !self.is_child(key)
            && report_sources.iter().all(|source| {
                self.session_parent(source).is_some_and(|parent|
                    self.canonical_session(parent) == self.canonical_session(key))
            })
    }

    pub fn digest_quota_session(&self, parent: &str, sources: &[String]) -> String {
        match sources {
            [source] => self.canonical_session(source).into(),
            _ => self.canonical_session(parent).into(),
        }
    }

    pub fn resolve(&self, source: &str) -> (String, Option<String>) {
        if self.is_pa_main(source) {
            return ("bot:pa".into(), Some("bot:pa".into()));
        }
        if source.starts_with("project:") {
            let scope = self.scope(source);
            return (scope.clone(), Some(scope));
        }
        let mut current = source;
        let mut positions = HashMap::new();
        let mut lineage: Vec<&str> = Vec::new();
        let root = loop {
            if let Some(&start) = positions.get(current) {
                // A corrupt cyclic chain has no root. Choose the same
                // representative and metadata order from any entry point.
                lineage[start..].sort_unstable_by(|a, b| b.cmp(a));
                break *lineage.last().unwrap_or(&source);
            }
            positions.insert(current, lineage.len());
            lineage.push(current);
            let dto = self.sessions.get(current);
            let canonical = dto
                .and_then(|row| row["runtime_session_id"].as_str())
                .unwrap_or(current);
            let parent = self
                .parents
                .get(current)
                .or_else(|| self.parents.get(canonical))
                .or_else(|| {
                    dto.and_then(|row| row["id"].as_u64())
                        .and_then(|id| self.parents.get(&id.to_string()))
                });
            let Some(parent) = parent else {
                break canonical;
            };
            current = parent;
        };
        let fallback_bot = lineage.iter().rev().find_map(|key| {
            let dto = self.sessions.get(*key);
            self.bot(key)
                .or_else(|| {
                    dto.and_then(|row| row["runtime_session_id"].as_str())
                        .and_then(|id| self.bot(id))
                })
                .or_else(|| {
                    dto.and_then(|row| row["bot_id"].as_str())
                        .and_then(|id| self.bot(id))
                })
        });
        let project = |key: &&str| {
            let cwd = self.sessions.get(*key)?.get("cwd")?.as_str()?;
            self.project(cwd).map(|name| format!("project:{name}"))
        };
        if let Some(bot) = fallback_bot {
            let author = format!("bot:{}", bot.id);
            let scope = lineage.iter().find_map(project);
            return (author.clone(), scope.or(Some(author)));
        }
        let scope = lineage.iter().rev().find_map(project);
        (scope.clone().unwrap_or_else(|| root.to_owned()), scope)
    }

    fn bot(&self, key: &str) -> Option<&bots::Bot> {
        let id = key.strip_prefix("bot:").unwrap_or(key);
        self.roster.bots.iter().find(|bot| {
            bot.id == id
                || self.roster.adopted.get(key) == Some(&bot.id)
                || bot
                    .main_session
                    .as_ref()
                    .is_some_and(|main| main.session_id == key)
        })
    }

    pub fn scope(&self, scope: &str) -> String {
        if let Some(id) = scope.strip_prefix("project:bot_") {
            return format!("bot:bot_{id}");
        }
        if !scope.starts_with("project:") {
            return scope.to_owned();
        }
        self.aliases()
            .get(scope)
            .and_then(Clone::clone)
            .unwrap_or_else(|| scope.to_owned())
    }

    pub fn rewrite(&self, author: &str, session: Option<&str>, scope: &str) -> (String, String) {
        // Approval and penalties must stay on the isolated digest account.
        if author.starts_with("auto_digest:") {
            return (author.to_owned(), scope.to_owned());
        }
        let (owner, inherited) = self.resolve(session.unwrap_or(author));
        let normalized = self.scope(scope);
        // Session lineage is not proof of a historical fact's ownership.
        // In particular, reusing a tab or a checkout basename cannot authorize
        // moving an independent project's records into the new session.
        if normalized.starts_with("project:")
            && inherited.as_deref().is_some_and(|target| target != normalized)
        {
            return (author.to_owned(), scope.to_owned());
        }
        let scope = normalized;
        let author = if inherited_is_unknown(&owner, author) {
            author.to_owned()
        } else {
            owner
        };
        (author, scope)
    }

    pub fn presentation(&self, key: &str) -> Value {
        if key == "auto_digest" {
            return json!({"type": "auto_digest"});
        }
        if key == "shared" {
            return json!({"type": "project", "project_name": "shared"});
        }
        let key = key.strip_prefix("auto_digest:").unwrap_or(key);
        if let Some(id) = key.strip_prefix("bot:") {
            let bot = self.bot(id);
            // `bot:pa` is the fixed PA partner identity, not a roster bot.
            let name = if id == "pa" { "PA" } else { bot.map(|b| b.name.as_str()).unwrap_or(id) };
            return json!({"type":"bot", "bot_id": id,
                "bot_name": name,
                "bot_avatar": bot.and_then(|b| b.avatar.as_deref()),
                "bot_agent_type": bot.and_then(|b| bots::agent_type(self.agent_catalog(), &b.backend_key))});
        }
        json!({"type":"project", "project_name": key.strip_prefix("project:")})
    }
}

fn inherited_is_unknown(owner: &str, author: &str) -> bool {
    !owner.starts_with("bot:")
        && !owner.starts_with("project:")
        && (author.starts_with("bot:") || author.starts_with("project:"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bot_prefers_leaf_and_never_registers_home_or_unopened_workspaces() {
        use kode_memory::runtime_context::{project_identity::registered_scope, project_scope};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let home = root.join("bot_demo");
        let child = root.join("palm-tools");
        let leaf = root.join("other");
        let unopened = root.join("unopened");
        for path in [&home, &child, &leaf, &unopened] {
            std::fs::create_dir_all(path).unwrap();
        }
        let mut bot: bots::Bot = serde_json::from_value(json!({
            "id":"bot_demo", "name":"demo", "backend_key":"codex",
            "workspaces":[child, unopened]
        })).unwrap();
        let directory = Directory {
            roster: bots::Roster {
                root: Some(root.display().to_string()),
                bots: vec![bot.clone()],
                ..Default::default()
            },
            parents: HashMap::from([
                ("leaf".into(), "child".into()), ("child".into(), "bot_demo".into()),
            ]),
            sessions: HashMap::from([
                ("bot_demo".into(), Arc::new(json!({"cwd":home}))),
                ("asset".into(), Arc::new(json!({"cwd":home.join("assets/cache"), "execution_cwd":leaf}))),
                ("child".into(), Arc::new(json!({"cwd":child}))),
                ("leaf".into(), Arc::new(json!({"cwd":leaf}))),
            ]),
            ..Default::default()
        };
        let routing = Routing { directory: Arc::new(directory), root: root.into(), ..Default::default() };
        assert_eq!(routing.resolve("bot_demo").1.as_deref(), Some("bot:bot_demo"));
        assert_eq!(routing.resolve("child").1.as_deref(), Some("project:palm-tools"));
        assert_eq!(routing.resolve("leaf").1.as_deref(), Some("project:other"));
        let scope = project_scope(root, &child).unwrap().unwrap();
        let nested = home.join("assets/cache");
        std::fs::create_dir_all(&nested).unwrap();
        routing.migration_key();
        assert!(routing.project(nested.to_str().unwrap()).is_none());
        assert_eq!(registered_scope(root, &nested).unwrap(), None);
        let identity = routing.identity_with_inheritance("bot_demo", Some(&bot), true);
        let disabled = routing.identity_with_inheritance("bot_demo", Some(&bot), false);
        assert!(disabled.authorized_scopes.is_empty());
        assert!(!disabled.scopes().contains(&scope));
        assert!(identity.scopes().contains(&scope));
        assert_eq!(identity.default_scope.as_deref(), Some("bot:bot_demo"));
        assert_eq!(registered_scope(root, &home).unwrap(), None);
        assert_eq!(registered_scope(root, &unopened).unwrap(), None);
        bot.workspaces.clear();
        assert!(!routing.identity_with_inheritance("bot_demo", Some(&bot), true).scopes().contains(&scope));
    }

    #[test]
    fn bot_default_workspace_does_not_override_child_read_or_write_scope() {
        let root = tempfile::tempdir().unwrap();
        let a = root.path().join("repo-a");
        let b = root.path().join("repo-b");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        let bot: bots::Bot = serde_json::from_value(json!({
            "id":"bot_demo", "name":"demo", "backend_key":"codex", "default_cwd":a
        })).unwrap();
        let directory = Directory {
            roster: bots::Roster { bots: vec![bot.clone()], ..Default::default() },
            parents: HashMap::from([("child".into(), "bot_demo".into())]),
            sessions: HashMap::from([
                ("bot_demo".into(), Arc::new(json!({"cwd":a}))),
                ("child".into(), Arc::new(json!({"cwd":b}))),
            ]),
            ..Default::default()
        };
        let routing = Routing { directory: Arc::new(directory), root: root.path().into(), ..Default::default() };
        assert_eq!(routing.resolve("bot_demo").1.as_deref(), Some("project:repo-a"));
        for enabled in [true, false, true] {
            let id = routing.identity_with_inheritance("child", Some(&bot), enabled);
            assert_eq!(id.project_scope.as_deref(), Some("project:repo-b"));
            assert_eq!(id.default_scope, id.project_scope);
            assert_eq!(id.scopes().contains(&"project:repo-a".to_string()), enabled);
        }
    }

    #[test]
    fn infers_only_local_owned_recent_children_and_registered_scopes() {
        let vault = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir_in(std::env::current_dir().unwrap()).unwrap();
        let path = workspace.path().join("inferred-repo");
        let unregistered = workspace.path().join("unregistered-repo");
        let builder = workspace.path().join(".builder");
        let home = workspace.path().join("bot_demo");
        for dir in [&path, &unregistered, &builder, &home] {
            std::fs::create_dir_all(dir).unwrap();
        }
        for repo in [&path, &unregistered] {
            std::fs::create_dir(repo.join(".git")).unwrap();
        }
        let scope = kode_memory::runtime_context::project_scope(vault.path(), &path).unwrap().unwrap();
        let mut bot: bots::Bot = serde_json::from_value(json!({
            "id":"bot_demo", "name":"demo", "backend_key":"codex"
        })).unwrap();
        let foreign: bots::Bot = serde_json::from_value(json!({
            "id":"bot_other", "name":"other", "backend_key":"codex"
        })).unwrap();
        let now = crate::now_ms();
        let mut directory = Directory {
            roster: bots::Roster { bots: vec![bot.clone(), foreign], ..Default::default() },
            ..Default::default()
        };
        for (id, main, cwd, activity) in [
            ("worker", "bot_demo", &path, now),
            ("worker-two", "bot_demo", &path, now - 1),
            ("unregistered", "bot_demo", &unregistered, now),
            ("builder", "bot_demo", &builder, now),
            ("home", "bot_demo", &home, now),
            ("stale", "bot_demo", &unregistered, 1),
            ("foreign", "bot_other", &path, now),
        ] {
            directory.parents.insert(id.into(), main.into());
            directory.sessions.insert(id.into(), Arc::new(json!({"cwd":cwd, "status":"exited"})));
            directory.local_child_activity.insert(id.into(), activity);
        }
        // Production links can use a retired principal while the published
        // directory only knows the child's public runtime ID.
        let worker = directory.sessions.remove("worker").unwrap();
        directory.sessions.insert("42".into(), worker);
        directory.bind_local_child_alias("worker", "42");
        let routing = Routing { directory: Arc::new(directory), root: vault.path().into(), ..Default::default() };
        let inferred = routing.inferred_workspaces(&bot);
        assert_eq!(inferred.len(), 2);
        assert_eq!(inferred[0].path, path.canonicalize().unwrap().to_string_lossy());
        assert_eq!(inferred[0].source_count, 2);
        assert_eq!(inferred[0].last_active_at, now);
        assert_eq!(inferred[1].project_scope, None);
        assert_eq!(kode_memory::runtime_context::project_identity::registered_scope(vault.path(), &unregistered).unwrap(), None);
        let identity = routing.identity_with_inheritance("bot_demo", Some(&bot), false);
        assert_eq!(identity.authorized_scopes, [scope.clone()]);
        assert_eq!(identity.default_scope.as_deref(), Some(scope.as_str()));
        assert_eq!(identity.project_scope.as_deref(), Some(scope.as_str()));

        bot.memory = Some(bots::BotMemoryConfig { default_scope: Some("bot".into()), ..Default::default() });
        let explicit = routing.identity_with_inheritance("bot_demo", Some(&bot), false);
        assert_eq!(explicit.default_scope.as_deref(), Some("bot:bot_demo"));
        bot.dismissed_workspaces.push(path.to_string_lossy().into_owned());
        assert!(routing.identity_with_inheritance("bot_demo", Some(&bot), false).authorized_scopes.is_empty());
        bot.auto_workspace_binding = false;
        assert!(routing.inferred_workspaces(&bot).is_empty());
    }

    #[test]
    fn main_home_uses_registered_project_from_recent_worktree_with_inheritance_off() {
        let vault = tempfile::tempdir().unwrap();
        let fixture = tempfile::tempdir_in(std::env::current_dir().unwrap()).unwrap();
        let repo = fixture.path().join("Projects/Palm-Tools");
        let unopened = fixture.path().join("Projects/NX2Apple");
        let group = fixture.path().join("kode/worktrees/Palm-Tools");
        let checkout = group.join("kode-repair-abcdef");
        let nested = checkout.join("kode");
        let impostor = group.join("kode-other-123abc");
        let home = fixture.path().join("bots/bot_demo");
        let admin = repo.join(".git/worktrees/repair");
        for path in [&admin, &nested, &impostor, &home, &unopened.join(".git"), &fixture.path().join(".git")] {
            std::fs::create_dir_all(path).unwrap();
        }
        std::fs::write(checkout.join(".git"), format!("gitdir: {}", admin.display())).unwrap();
        std::fs::write(admin.join("commondir"), "../..").unwrap();
        std::fs::write(admin.join("gitdir"), checkout.join(".git").to_str().unwrap()).unwrap();
        let scope = kode_memory::runtime_context::project_scope(vault.path(), &repo).unwrap().unwrap();
        let other = kode_memory::runtime_context::project_scope(vault.path(), &unopened).unwrap().unwrap();

        let mut bot: bots::Bot = serde_json::from_value(json!({
            "id":"bot_demo", "name":"demo", "backend_key":"codex",
            "main_session":{"runtime":"dsh","session_id":"session-main"},
            "workspaces":[repo, unopened]
        })).unwrap();
        let mut directory = Directory {
            roster: bots::Roster { root: Some(fixture.path().join("bots").display().to_string()), bots: vec![bot.clone()], ..Default::default() },
            sessions: HashMap::from([
                ("session-main".into(), Arc::new(json!({"cwd":home}))),
            ]),
            ..Default::default()
        };
        for (id, cwd) in [("session-worker", nested), ("session-unregistered", impostor)] {
            directory.parents.insert(id.into(), "session-main".into());
            directory.local_child_activity.insert(id.into(), crate::now_ms());
            directory.sessions.insert(id.into(), Arc::new(json!({"cwd":cwd,"status":"idle"})));
        }
        let mut routing = Routing {
            directory: Arc::new(directory),
            root: vault.path().into(),
            ..Default::default()
        };
        let identity = routing.identity_with_inheritance("session-main", Some(&bot), false);
        assert_eq!(identity.authorized_scopes, [scope.clone()]);
        assert_eq!(identity.project_scope.as_deref(), Some(scope.as_str()));
        assert_eq!(identity.default_scope, identity.project_scope);
        assert!(!identity.scopes().contains(&other));
        assert!(routing.inferred_workspaces(&bot).iter().all(|row| row.project_scope.is_none()));

        // DSH often projects a linked checkout onto the configured main
        // workspace while retaining its actual execution directory.
        Arc::get_mut(&mut routing.directory).unwrap().sessions.insert(
            "session-worker".into(),
            Arc::new(json!({"cwd":repo,"execution_cwd":checkout,"status":"idle"})),
        );
        let projected = routing.identity_with_inheritance("session-main", Some(&bot), false);
        assert_eq!(projected.authorized_scopes, [scope.clone()]);
        assert_eq!(projected.project_scope.as_deref(), Some(scope.as_str()));

        bot.dismissed_workspaces.push(repo.to_string_lossy().into_owned());
        let dismissed = routing.identity_with_inheritance("session-main", Some(&bot), false);
        assert!(dismissed.authorized_scopes.is_empty());
        assert!(dismissed.project_scope.is_none());
    }

    #[test]
    fn first_prompt_accepts_pa_alias_before_cursor_refresh() {
        let mut directory = Directory::default();
        directory.sessions.insert("alias".into(), Arc::new(json!({"pa_main":true})));
        let routing = Routing { directory: Arc::new(directory), ..Default::default() };
        assert_eq!(routing.resolve("alias").0, "bot:pa");
    }

    #[test]
    fn pa_read_scopes_exclude_private_workspaces() {
        let tmp = tempfile::tempdir().unwrap();
        let public = tmp.path().join("visible");
        let secret = tmp.path().join("hidden");
        for dir in [&public, &secret] { std::fs::create_dir(dir).unwrap(); }
        let mut routing = Routing { root: tmp.path().into(), ..Default::default() };
        Arc::get_mut(&mut routing.directory).unwrap().roster.bots.push(serde_json::from_value(json!({
            "id":"bot_demo", "name":"demo", "backend_key":"codex"
        })).unwrap());
        Arc::get_mut(&mut routing.directory).unwrap().sessions.insert("42".into(), Arc::new(json!({"id":42,"cwd":tmp.path(),"pa_main":true})));
        for path in [&public, &secret] {
            kode_memory::runtime_context::project_scope(tmp.path(), path).unwrap();
        }
        let mut profile = kode_relay_protocol::PaCognitiveProfile::default();
        profile.private_scopes.push(serde_json::from_value(json!({
            "scope_kind":"workspace", "scope_id":secret, "pa_private":true
        })).unwrap());
        let doc = json!({"global":{"workspaceIds":["a","b"]},"tables":{"workspaces":{"a":{"path":public},"b":{"path":secret}}}});
        for bot in [
            json!({"id":"bot_offline","main_session":{"runtime":"dsh","session_id":"offline"}}),
            json!({"id":"bot_bound","workspaces":[public,secret]}),
            json!({"id":"bot_default","default_cwd":secret}),
        ] {
            let mut row = bot;
            row["name"] = row["id"].clone();
            row["backend_key"] = json!("codex");
            Arc::get_mut(&mut routing.directory).unwrap().roster.bots.push(serde_json::from_value(row).unwrap());
        }
        let scopes = routing.pa_scopes("42", &profile, &doc);
        let mut identity = routing.identity("42", None);
        identity.authorized_scopes = scopes;
        assert_eq!(identity.scopes(), ["bot:pa", "shared", "bot:bot_demo", "bot:bot_offline", "project:visible"]);
        assert_eq!(identity.default_scope.as_deref(), Some("bot:pa"));
        assert!(identity.project_scope.is_none() && identity.bot_scope.is_none());
        profile.private_scopes.push(serde_json::from_value(json!({
            "scope_kind":"session", "scope_id":"42", "pa_private":true
        })).unwrap());
        assert!(routing.pa_scopes("42", &profile, &doc).is_empty());
    }

    #[test]
    fn pa_main_session_uses_a_fixed_partner_identity() {
        let row = Arc::new(json!({"id":42,"cwd":"/repos/drifted","runtime_session_id":"pa-runtime"}));
        let directory = Directory {
            sessions: ["42", "kode:runtime:gui:42", "pa-runtime"].into_iter()
                .map(|key| (key.to_owned(), row.clone())).collect(),
            ..Default::default()
        };
        let routing = Routing {
            directory: Arc::new(directory),
            pa_main_session: Some("42".into()),
            ..Default::default()
        };
        for source in ["42", "pa-runtime", "kode:runtime:gui:42"] {
            assert_eq!(routing.session_aliases(source), ["42", "kode:runtime:gui:42", "pa-runtime"]);
            assert_eq!(routing.resolve(source), ("bot:pa".into(), Some("bot:pa".into())));
            let identity = routing.identity(source, None);
            assert_eq!(identity.author, "bot:pa");
            assert_eq!(identity.default_scope.as_deref(), Some("bot:pa"));
            assert!(identity.project_scope.is_none());
            assert_eq!(identity.scopes(), vec!["bot:pa".to_owned(), "shared".to_owned()]);
        }
        assert_eq!(routing.presentation("bot:pa")["bot_name"], "PA");
        assert_ne!(routing.resolve("unrelated"), ("bot:pa".into(), Some("bot:pa".into())));
    }

    #[test]
    fn digest_presentation_preserves_the_underlying_owner() {
        let routing = Routing::default();
        for key in ["bot:example", "project:example"] {
            assert_eq!(routing.presentation(&format!("auto_digest:{key}")), routing.presentation(key));
        }
    }

    #[test]
    fn resolves_nested_children_and_normalizes_legacy_scopes() {
        let directory = Directory {
            parents: HashMap::from([
                ("leaf".into(), "child".into()),
                ("child".into(), "root".into()),
                ("other-child".into(), "root".into()),
            ]),
            sessions: HashMap::from([
                (
                    "leaf".into(),
                    Arc::new(json!({"cwd":"/repos/worktree"})),
                ),
                (
                    "root".into(),
                    Arc::new(json!({"cwd":"/repos/Project"})),
                ),
            ]),
            ..Default::default()
        };
        let mut routing = Routing { directory: Arc::new(directory), ..Default::default() };
        assert!(!routing.digest_allowed("leaf", &[]));
        assert!(!routing.digest_allowed("child", &["leaf".into()]));
        assert!(routing.digest_allowed("root", &["child".into()]));
        assert!(routing.digest_allowed("root", &["other-child".into()]));
        assert_ne!(
            routing.digest_quota_session("root", &["child".into()]),
            routing.digest_quota_session("root", &["other-child".into()])
        );
        assert!(!routing.digest_allowed("root", &["unrelated".into()]));
        routing.projects.lock().extend([
            ("/repos/worktree".into(), Some("child-project".into())),
            ("/repos/Project".into(), Some("Project".into())),
        ]);
        routing.scopes.set(HashMap::from([("project:worktree".into(), Some("project:Project".into()))])).unwrap();
        assert_eq!(
            routing.resolve("leaf"),
            ("project:Project".into(), Some("project:Project".into()))
        );
        assert_eq!(
            routing.rewrite("leaf", Some("leaf"), "project:worktree"),
            ("project:Project".into(), "project:Project".into())
        );
        assert_eq!(routing.scope("project:bot_example"), "bot:bot_example");
        Arc::get_mut(&mut routing.directory).unwrap().parents.insert("root".into(), "leaf".into());
        assert_eq!(routing.resolve("leaf"), routing.resolve("child"));
    }

    #[test]
    fn owner_refresh_does_not_reassign_an_independent_checkout_by_basename() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let first = root.join("a/demo");
        let other = root.join("b/demo");
        for path in [&first, &other] {
            std::fs::create_dir_all(path.join(".git")).unwrap();
        }
        let first_scope = project(root, first.to_str().unwrap()).unwrap();
        let second_scope = project(root, other.to_str().unwrap()).unwrap();
        assert_ne!(first_scope, second_scope);
        let routing = Routing {
            root: root.to_owned(),
            directory: Arc::new(Directory {
                sessions: HashMap::from([(
                    "slot".into(), Arc::new(json!({"execution_cwd":other,"cwd":other})),
                )]),
                worktrees: vec![("demo".into(), other.to_string_lossy().into_owned())],
                ..Default::default()
            }),
            ..Default::default()
        };
        assert_eq!(routing.scope("project:demo"), "project:demo");
        assert_eq!(
            routing.rewrite("original", Some("slot"), "project:demo"),
            ("original".into(), "project:demo".into())
        );
    }

    #[tokio::test]
    async fn directory_is_revision_scoped_and_project_resolution_is_lazy() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let ctx = crate::build_test_ctx(Default::default(), "test".into());
        ctx.runtimes.open(&root.join("runtime.sqlite")).unwrap();
        let hub = Hub::open(super::super::Config {
            node_id: "memory-test".into(), database: root.join("hub.sqlite"), peers: vec![],
        }, &ctx).unwrap();
        for name in ["one", "two"] {
            std::fs::create_dir_all(root.join(name).join(".git")).unwrap();
        }
        let input = serde_json::from_value(json!({
            "runtime":"dsh","boot_id":"boot-1","sessions":[
                {"session_id":"a","dto":{"runtime_session_id":"a","cwd":root.join("one"),"model":"gpt-6"},"events":[]},
                {"session_id":"b","dto":{"runtime_session_id":"b","cwd":root.join("two")},"events":[]}
            ]
        })).unwrap();
        ctx.runtimes.publish(&ctx, input).unwrap();
        let first = Routing::new(&hub, root);
        let second = Routing::new(&hub, root);
        assert!(Arc::ptr_eq(&first.directory, &second.directory));
        assert!(first.projects.lock().is_empty());
        assert!(first.agents.get().is_none());
        assert!(first.sessions["a"].get("avatar_image").is_none());
        assert_eq!(first.resolve("a").1.as_deref(), Some("project:one"));
        assert_eq!(first.projects.lock().len(), 1);
        assert!(second.projects.lock().is_empty());
        let owner = Routing::for_owner(&hub, root);
        assert!(Arc::ptr_eq(&owner, &Routing::for_owner(&hub, root)));
        hub.store.save_document("bots", 0, json!({"bots":[]})).unwrap();
        assert!(!Arc::ptr_eq(&first.directory, &Routing::new(&hub, root).directory));
        assert!(!Arc::ptr_eq(&owner, &Routing::for_owner(&hub, root)));
    }

    #[test]
    fn presents_canonical_budget_subjects_and_legacy_digest_provenance() {
        let routing = Routing::default();
        assert_eq!(routing.presentation("auto_digest"), json!({"type": "auto_digest"}));
        assert_eq!(
            routing.presentation("shared"),
            json!({"type": "project", "project_name": "shared"})
        );
        assert_eq!(routing.presentation("codebuddy")["project_name"], Value::Null);
        assert_eq!(
            routing.presentation("auto_digest:bot:demo"),
            routing.presentation("bot:demo")
        );
    }

    #[test]
    fn merges_budget_charges_once() {
        let dir = tempfile::tempdir().unwrap();
        let mut budget = kode_memory::budget::BudgetStore::open(dir.path()).unwrap();
        budget.try_charge("child", 1.0).unwrap();
        budget.try_charge("bot:root", 2.0).unwrap();
        let route = |_: &str| "bot:root".to_owned();
        budget.route_authors(route).unwrap();
        budget.route_authors(route).unwrap();
        let mut budget = kode_memory::budget::BudgetStore::open(dir.path()).unwrap();
        let rows = budget.iter_authors();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].0, "bot:root");
        assert!((rows[0].1 - 12.0).abs() < 0.01);
    }
}
