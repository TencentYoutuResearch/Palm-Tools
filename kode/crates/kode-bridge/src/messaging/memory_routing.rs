use super::{bots, session_visibility, Hub};
use serde_json::{json, Value};
use std::{collections::HashMap, path::Path};

pub(super) struct Routing {
    roster: bots::Roster,
    agents: Value,
    parents: HashMap<String, String>,
    sessions: HashMap<String, Value>,
    scopes: HashMap<String, Option<String>>,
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

impl Routing {
    pub fn new(hub: &Hub, root: &Path) -> Self {
        let roster = bots::roster(hub)
            .map(|(_, roster)| roster)
            .unwrap_or_default();
        let tree = hub
            .store
            .document(super::session_tree::DOCUMENT)
            .unwrap_or_default();
        let mut routing = Self {
            roster,
            agents: hub.store.document("agents").unwrap_or_default()["value"].clone(),
            parents: HashMap::new(),
            sessions: HashMap::new(),
            scopes: HashMap::new(),
        };
        if let Some(ctx) = hub.ctx.upgrade() {
            // Cold aliases are required for legacy memory ownership. Only project
            // routing fields, never transcript previews or artwork.
            let mut snapshots: Vec<_> = ctx.runtimes.shared_identities().iter().map(|row| {
                let mut dto = json!({});
                for field in ["id","runtime","runtime_session_id","session_uuid","native_thread_id",
                    "backend_key","cwd","execution_cwd","status","bot_id","bot_kind","agent_id"] {
                    if let Some(value) = row["dto"].get(field) { dto[field] = value.clone(); }
                }
                json!({"local_id":row["local_id"],"dto":dto})
            }).collect();
            let mut projects = HashMap::new();
            let index = hub.store.shared_document("session-index").unwrap_or_default();
            let bots = hub.store.document("bots").unwrap_or_default();
            let workspaces = hub.store.shared_document("workspaces").unwrap_or_default();
            session_visibility::project_mobile_workspaces(&mut snapshots, &workspaces, &index);
            let main_aliases = session_visibility::main_aliases_for(&ctx, &bots, &index);
            session_visibility::project_session_identity(
                &mut snapshots,
                &bots,
                &index,
                &routing.agents["desktop_ids"],
                None,
                &main_aliases,
            );
            let keys = session_visibility::snapshot_session_keys(&snapshots, &index);
            for (snapshot, mut aliases) in snapshots.into_iter().zip(keys) {
                let mut dto = snapshot["dto"].clone();
                let canonical = dto["runtime_session_id"]
                    .as_str()
                    .or_else(|| aliases.first().map(String::as_str))
                    .unwrap_or_default()
                    .to_owned();
                if let Some(id) = dto["id"].as_u64().or_else(|| snapshot["local_id"].as_u64()) {
                    aliases.push(id.to_string());
                    aliases.push(format!("kode:runtime:gui:{id}"));
                }
                if let Some(path) = dto["cwd"].as_str() {
                    let name = projects
                        .entry(path.to_owned())
                        .or_insert_with(|| project(root, path));
                    dto["memory_project"] = json!(&*name);
                }
                for alias in aliases {
                    routing.sessions.insert(alias, dto.clone());
                }
                if !canonical.is_empty() {
                    routing.sessions.insert(canonical, dto);
                }
            }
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
            if let Some(id) = row["child_id"]
                .as_u64()
                .filter(|_| row["child_node_id"].is_null())
            {
                routing.parents.entry(id.to_string()).or_insert(parent);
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
        for dto in routing.sessions.values() {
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
            let scope = dto["memory_project"]
                .as_str()
                .filter(|name| *name != old)
                .map(|name| format!("project:{name}"));
            let Some(scope) = scope else { continue };
            routing
                .scopes
                .entry(format!("project:{old}"))
                .and_modify(|value| {
                    if value.as_ref() != Some(&scope) {
                        *value = None;
                    }
                })
                .or_insert(Some(scope));
        }
        for (checkout, primary) in super::worktrees::memory_worktree_paths(hub) {
            if let (Some(old), Some(new)) = (slug(&checkout), project(root, &primary)) {
                routing.add_scope_alias(old, format!("project:{new}"));
            }
        }
        routing.verify_aliases(root);
        routing
    }

    fn verify_aliases(&mut self, root: &Path) {
        if self.scopes.is_empty() {
            return;
        }
        // An execution directory name can also be another project's slug.
        // Never move that project's facts merely because a session used it.
        let verified = kode_memory::runtime_context::project_identity::verified_project_aliases(root)
            .unwrap_or_default();
        self.scopes.retain(|from, to| {
            verified.iter().any(|(alias, target)| alias == from && to.as_ref() == Some(target))
        });
    }

    /// Only owner-side reconciliation needs to move historical records. A
    /// repeated refresh with the same session lineage must not scan the vault.
    pub fn migration_key(&self) -> u64 {
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut keys = self.sessions.keys().chain(self.parents.keys())
            .chain(self.roster.adopted.keys()).chain(self.scopes.keys()).collect::<Vec<_>>();
        keys.sort_unstable();
        keys.dedup();
        let mut hash = DefaultHasher::new();
        for key in keys {
            key.hash(&mut hash);
            self.resolve(key).hash(&mut hash);
            self.scopes.get(key).hash(&mut hash);
        }
        hash.finish()
    }

    /// A write preference must never change ownership migration or the
    /// project's allowed scopes. Keep resolve() independent of preferences.
    pub fn identity(&self, source: &str, bot: Option<&bots::Bot>) -> kode_memory::mcp_server::AgentIdentity {
        let (author, inherited) = self.resolve(source);
        let project_scope = inherited.filter(|scope| scope.starts_with("project:"));
        let bot_scope = bot.map(bots::Bot::memory_scope);
        let author = bot_scope.clone().unwrap_or(author);
        let default_scope = match bot.and_then(|b| b.memory.as_ref()?.default_scope.as_deref()) {
            Some("bot") => bot_scope.clone(),
            Some("shared") => None,
            _ => project_scope.clone().or_else(|| bot_scope.clone()),
        };
        kode_memory::mcp_server::AgentIdentity {
            author, default_scope, project_scope, bot_scope, session: source.into(), usage_session: None,
            record_usage: source != "owner",
        }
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

    fn add_scope_alias(&mut self, old: &str, scope: String) {
        let key = format!("project:{old}");
        self.scopes
            .entry(key)
            .and_modify(|value| {
                if value.as_ref() != Some(&scope) {
                    *value = None;
                }
            })
            .or_insert(Some(scope));
    }

    pub fn resolve(&self, source: &str) -> (String, Option<String>) {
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
        let fallback_project = lineage
            .iter()
            .rev()
            .find_map(|key| self.sessions.get(*key)?.get("memory_project")?.as_str());
        let scope = fallback_project.map(|name| format!("project:{name}"));
        if let Some(bot) = fallback_bot {
            let author = format!("bot:{}", bot.id);
            let home_project = fallback_project == Some(bot.id.as_str());
            return (
                author.clone(),
                if home_project {
                    Some(author)
                } else {
                    scope.or(Some(author))
                },
            );
        }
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
        self.scopes
            .get(scope)
            .and_then(Clone::clone)
            .unwrap_or_else(|| scope.to_owned())
    }

    pub fn rewrite(&self, author: &str, session: Option<&str>, scope: &str) -> (String, String) {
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
        if let Some(id) = key.strip_prefix("bot:") {
            let bot = self.bot(id);
            return json!({"type":"bot", "bot_id": id,
                "bot_name": bot.map(|b| b.name.as_str()).unwrap_or(id),
                "bot_avatar": bot.and_then(|b| b.avatar.as_deref()),
                "bot_agent_type": bot.and_then(|b| bots::agent_type(&self.agents, &b.backend_key))});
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
    fn resolves_nested_children_and_normalizes_legacy_scopes() {
        let mut routing = Routing {
            roster: bots::Roster::default(),
            agents: Value::Null,
            parents: HashMap::from([
                ("leaf".into(), "child".into()),
                ("child".into(), "root".into()),
            ]),
            sessions: HashMap::from([
                (
                    "leaf".into(),
                    json!({"cwd":"/repos/worktree", "memory_project":"child-project"}),
                ),
                (
                    "root".into(),
                    json!({"cwd":"/repos/Project", "memory_project":"Project"}),
                ),
            ]),
            scopes: HashMap::new(),
        };
        routing.add_scope_alias("worktree", "project:Project".into());
        assert_eq!(
            routing.resolve("leaf"),
            ("project:Project".into(), Some("project:Project".into()))
        );
        assert_eq!(
            routing.rewrite("leaf", Some("leaf"), "project:worktree"),
            ("project:Project".into(), "project:Project".into())
        );
        assert_eq!(routing.scope("project:bot_example"), "bot:bot_example");
        routing.parents.insert("root".into(), "leaf".into());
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
        let mut routing = Routing {
            roster: bots::Roster::default(),
            agents: Value::Null,
            parents: HashMap::new(),
            sessions: HashMap::from([(
                "slot".into(), json!({"execution_cwd":other, "memory_project":second_scope}),
            )]),
            scopes: HashMap::new(),
        };
        routing.add_scope_alias("demo", format!("project:{second_scope}"));
        routing.verify_aliases(root);
        assert_eq!(routing.scope("project:demo"), "project:demo");
        assert_eq!(
            routing.rewrite("original", Some("slot"), "project:demo"),
            ("original".into(), "project:demo".into())
        );
    }

    #[test]
    fn merges_budget_charges_once() {
        let dir = tempfile::tempdir().unwrap();
        let mut budget = kode_memory::budget::BudgetStore::open(dir.path()).unwrap();
        budget.try_charge("child", 1.0).unwrap();
        budget.try_charge("root", 2.0).unwrap();
        let route = |_: &str| "root".to_owned();
        budget.route_authors(route).unwrap();
        budget.route_authors(route).unwrap();
        let mut budget = kode_memory::budget::BudgetStore::open(dir.path()).unwrap();
        let rows = budget.iter_authors();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].0, "root");
        assert!((rows[0].1 - 12.0).abs() < 0.01);
    }
}
