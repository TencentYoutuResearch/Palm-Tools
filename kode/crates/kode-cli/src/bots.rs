use std::{
    fs,
    io::{self, IsTerminal, Read},
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, bail, ensure};
use clap::{Args, Subcommand};
use kode_bridge::messaging::{
    self, Hub,
    bots::{self, Bot, RevisionConflict},
};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};

use crate::Bridge;

const ROSTER: &str = kode_relay_protocol::BOT_ROSTER_PATH;
const WATCHES: &str = "/api/v1/messaging/workbench/watches";

#[derive(Subcommand)]
pub(crate) enum Command {
    List,
    Show {
        bot: String,
    },
    Create {
        #[arg(long)]
        name: String,
        #[command(flatten)]
        config: Config,
    },
    Update {
        bot: String,
        #[arg(long)]
        name: Option<String>,
        #[command(flatten)]
        config: Config,
        #[arg(long, default_value_t = true, action = clap::ArgAction::Set)]
        notify_session: bool,
    },
    Delete {
        bot: String,
        #[arg(long)]
        yes: bool,
    },
    Workspace {
        #[command(subcommand)]
        command: Workspace,
    },
    Role {
        #[command(subcommand)]
        command: Role,
    },
    Schedule {
        #[command(subcommand)]
        command: Schedule,
    },
    Export {
        bot: String,
        #[arg(short, long)]
        output: Option<PathBuf>,
    },
    Apply {
        #[arg(short = 'f', long)]
        file: PathBuf,
        #[arg(long, default_value_t = true, action = clap::ArgAction::Set)]
        notify_session: bool,
    },
}

#[derive(Args)]
pub(crate) struct Config {
    #[arg(long)]
    tagline: Option<String>,
    #[arg(long, conflicts_with = "persona_file")]
    persona: Option<String>,
    #[arg(long)]
    persona_file: Option<PathBuf>,
    #[arg(long)]
    avatar: Option<String>,
    #[arg(long)]
    banner: Option<String>,
    #[arg(long)]
    backend: Option<String>,
    #[arg(long, conflicts_with = "clear_model")]
    model: Option<String>,
    #[arg(long)]
    clear_model: bool,
    /// Clear an optional field. Repeat to clear multiple fields.
    #[arg(long, value_parser = ["tagline", "avatar", "banner", "persona", "default-cwd", "workspace", "outbound", "memory", "delegation", "memory-scope", "delegation-prompt"])]
    clear: Vec<String>,
    #[arg(long, value_parser = clap::builder::PossibleValuesParser::new(bots::PERMISSION_MODES.iter().copied()))]
    permission: Option<String>,
    #[arg(long)]
    default_cwd: Option<String>,
    #[arg(long = "workspace", num_args = 1..)]
    workspaces: Vec<String>,
    #[arg(long, value_parser = ["direct", "draft"])]
    outbound: Option<String>,
    #[arg(long, num_args = 0..=1, default_missing_value = "true", require_equals = true)]
    pinned: Option<bool>,
    #[arg(long)]
    memory_enabled: Option<bool>,
    #[arg(long)]
    auto_recall: Option<bool>,
    #[arg(long, value_parser = ["bot", "project", "shared"])]
    memory_scope: Option<String>,
    #[arg(long)]
    delegation_enabled: Option<bool>,
    #[arg(long, conflicts_with = "delegation_prompt_file")]
    delegation_prompt: Option<String>,
    #[arg(long)]
    delegation_prompt_file: Option<PathBuf>,
}

#[derive(Subcommand)]
pub(crate) enum Workspace {
    List { bot: String },
    Add { bot: String, path: String },
    Remove { bot: String, path: String },
    SetDefault { bot: String, path: String },
}

#[derive(Subcommand)]
pub(crate) enum Role {
    List {
        bot: String,
    },
    Upsert {
        bot: String,
        #[command(flatten)]
        selector: RoleSelector,
        #[arg(long)]
        description: Option<String>,
        #[arg(long, value_parser = ["agent", "bot"])]
        target_kind: Option<String>,
        #[arg(long = "bot", value_name = "NAME_OR_ID")]
        target_bot: Option<String>,
        #[arg(long, visible_alias = "mode", value_parser = ["child", "main"])]
        bot_session_mode: Option<String>,
        #[arg(long, visible_alias = "backend")]
        profile_id: Option<String>,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        reasoning_effort: Option<String>,
    },
    Remove {
        bot: String,
        #[command(flatten)]
        selector: RoleSelector,
    },
}

#[derive(Args)]
#[group(required = true, multiple = true)]
#[derive(Clone)]
pub(crate) struct RoleSelector {
    #[arg(long)]
    id: Option<String>,
    #[arg(long)]
    name: Option<String>,
}

#[derive(Subcommand)]
pub(crate) enum Schedule {
    List {
        bot: String,
    },
    Upsert {
        bot: String,
        #[arg(long)]
        id: Option<String>,
        #[arg(long)]
        name: String,
        #[arg(long)]
        cron: String,
        #[arg(
            long,
            required_unless_present = "instructions_file",
            conflicts_with = "instructions_file"
        )]
        instructions: Option<String>,
        #[arg(long)]
        instructions_file: Option<PathBuf>,
        #[arg(long)]
        enabled: Option<bool>,
        #[arg(long, value_parser = ["plan", "default", "acceptEdits"])]
        permission: Option<String>,
        #[arg(long, value_parser = ["always", "attention", "never"])]
        notify: Option<String>,
    },
    Remove {
        bot: String,
        #[arg(long)]
        id: String,
    },
}

struct Store {
    bridge: Bridge,
    local: Option<std::sync::Arc<Hub>>,
    local_paths: bool,
}

impl Store {
    async fn connect(bridge: Bridge, remote: bool) -> Result<Self> {
        let mut store = Self {
            bridge,
            local: None,
            local_paths: !remote,
        };
        match store.http(Method::GET, ROSTER, None).await {
            Ok(_) => {}
            Err(error) if !remote && crate::offline(&error) => {
                let path = kode_bridge::host_discovery::workbench_connection_path().context(
                    "offline partner storage requires workbench discovery to be enabled",
                )?;
                let root = path
                    .parent()
                    .context("workbench metadata has no parent directory")?;
                let connection = kode_bridge::host_discovery::read_connection_with_token(&path)?;
                if let Some((origin, token, _)) = &connection {
                    // A responding published host is authoritative even if its
                    // health probe was rejected or returned an unexpected payload.
                    match store
                        .bridge
                        .client
                        .get(format!("{origin}{ROSTER}"))
                        .bearer_auth(token)
                        .send()
                        .await
                    {
                        Err(error) if error.is_connect() => {}
                        Err(error) => return Err(error.into()),
                        Ok(_) => bail!("published Workbench is reachable but discovery failed"),
                    }
                }
                let config_path = connection
                    .and_then(|(_, _, conn)| conn.server_config)
                    .unwrap_or_else(|| root.join("workbench-server.json"));
                let config = match fs::read(config_path) {
                    Ok(bytes) => serde_json::from_slice(&bytes)?,
                    Err(error) if error.kind() == io::ErrorKind::NotFound => messaging::Config {
                        node_id: "local".into(),
                        database: root.join("workbench.sqlite"),
                        peers: vec![],
                    },
                    Err(error) => return Err(error.into()),
                };
                let ctx = kode_bridge::build_runtime_ctx(
                    kode_core::config::Config::default(),
                    String::new(),
                );
                store.local = Some(Hub::open(config, &ctx)?);
            }
            Err(error) => return Err(error),
        }
        Ok(store)
    }

    async fn http(&self, method: Method, path: &str, body: Option<Value>) -> Result<Value> {
        let mut request = self
            .bridge
            .client
            .request(method, format!("{}{path}", self.bridge.host));
        let token = match &self.bridge.token {
            Some(token) => token.clone(),
            None => kode_bridge::load_or_init_bridge_token()?,
        };
        request = request.bearer_auth(token);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await?;
        let status = response.status();
        if status == StatusCode::CONFLICT {
            return Err(RevisionConflict.into());
        }
        ensure!(
            status.is_success(),
            "bridge returned {status}: {}",
            response.text().await?
        );
        Ok(response.json().await?)
    }

    async fn roster(&self) -> Result<(u64, Vec<Value>)> {
        if let Some(local) = &self.local {
            let (revision, roster) = bots::roster(local)?;
            return Ok((revision, roster.bots.iter().map(|bot| json!(bot)).collect()));
        }
        let mut data = self.http(Method::GET, ROSTER, None).await?;
        let revision = data["revision"]
            .as_u64()
            .context("missing roster revision")?;
        let mut rows: Vec<Value> = serde_json::from_value(data["bots"].take())?;
        for row in &mut rows {
            let fields = row.as_object_mut().context("invalid bot in roster")?;
            fields.remove("notification_unread");
            fields.remove("avatar_image");
        }
        Ok((revision, rows))
    }

    async fn change(&self, mut edit: impl FnMut(&[Value]) -> Result<Value>) -> Result<Value> {
        for _ in 0..8 {
            let (revision, rows) = self.roster().await?;
            let mut body = edit(&rows)?;
            if body["action"] == "unchanged" {
                return Ok(body["result"].take());
            }
            body["expected_version"] = json!(revision);
            let result = if let Some(local) = &self.local {
                bots::change_request(local, body).await.map(|change| json!({
                    "bots": change.roster.bots, "saved_id": change.saved_id, "warnings": change.warnings,
                }))
            } else {
                self.http(Method::POST, ROSTER, Some(body)).await
            };
            match result {
                Err(error) if error.is::<RevisionConflict>() => continue,
                other => return other,
            }
        }
        Err(RevisionConflict.into())
    }

    async fn watches(&self, body: Option<Value>) -> Result<Value> {
        if let Some(local) = &self.local {
            return bots::schedule_watches(local, body);
        }
        self.http(
            if body.is_some() {
                Method::POST
            } else {
                Method::GET
            },
            WATCHES,
            body,
        )
        .await
    }

    fn path(&self, raw: &str) -> Result<String> {
        let path = Path::new(raw);
        if !self.local_paths {
            return Ok(raw.to_owned());
        }
        let absolute = if path.is_absolute() {
            path.to_path_buf()
        } else {
            std::env::current_dir()?.join(path)
        };
        let normalized = absolute.canonicalize().unwrap_or(absolute);
        Ok(kode_core::pty::simplify_windows_path(&normalized)
            .to_string_lossy()
            .into_owned())
    }
}

fn find<'a>(rows: &'a [Value], target: &str) -> Result<&'a Value> {
    if let Some(row) = rows.iter().find(|row| row["id"] == target) {
        return Ok(row);
    }
    let matches: Vec<_> = rows.iter().filter(|row| row["name"] == target).collect();
    match matches.as_slice() {
        [row] => Ok(row),
        [] => bail!("unknown partner {target:?}"),
        _ => bail!(
            "ambiguous partner {target:?}; use one of: {}",
            matches
                .iter()
                .filter_map(|row| row["id"].as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ),
    }
}

fn by_id<'a>(rows: &'a [Value], id: &str) -> Result<&'a Value> {
    rows.iter()
        .find(|row| row["id"] == id)
        .with_context(|| format!("partner {id:?} no longer exists"))
}

fn text_or_file(text: Option<String>, file: Option<PathBuf>) -> Result<Option<String>> {
    match file {
        Some(path) => Ok(Some(
            fs::read_to_string(&path).with_context(|| format!("read {}", path.display()))?,
        )),
        None => Ok(text),
    }
}

impl Config {
    fn patch(self, store: &Store) -> Result<(Value, Option<bool>)> {
        let mut patch = json!({});
        for key in self.clear {
            if key == "memory-scope" {
                patch["memory"]["defaultScope"] = Value::Null;
                continue;
            }
            if key == "delegation-prompt" {
                patch["delegation"]["triggerPrompt"] = Value::Null;
                continue;
            }
            let field = match key.as_str() {
                "default-cwd" => "default_cwd",
                "workspace" => "workspaces",
                other => other,
            };
            patch[field] = match field {
                "workspaces" => json!([]),
                "persona" => json!(""),
                _ => Value::Null,
            };
        }
        if self.clear_model {
            patch["model"] = Value::Null;
        }
        for (field, value) in [
            ("tagline", self.tagline),
            ("persona", text_or_file(self.persona, self.persona_file)?),
            ("avatar", self.avatar),
            ("banner", self.banner),
            ("backend_key", self.backend),
            ("model", self.model),
            ("permission_ceiling", self.permission),
            ("outbound", self.outbound),
            (
                "default_cwd",
                self.default_cwd.map(|path| store.path(&path)).transpose()?,
            ),
        ] {
            if let Some(value) = value {
                patch[field] = json!(value);
            }
        }
        if !self.workspaces.is_empty() {
            patch["workspaces"] = json!(
                self.workspaces
                    .iter()
                    .map(|path| store.path(path))
                    .collect::<Result<Vec<_>>>()?
            );
        }
        for (section, field, value) in [
            ("memory", "enabled", json!(self.memory_enabled)),
            ("memory", "autoRecall", json!(self.auto_recall)),
            ("memory", "defaultScope", json!(self.memory_scope)),
            ("delegation", "enabled", json!(self.delegation_enabled)),
            (
                "delegation",
                "triggerPrompt",
                json!(text_or_file(
                    self.delegation_prompt,
                    self.delegation_prompt_file
                )?),
            ),
        ] {
            if !value.is_null() {
                if patch[section].is_null() {
                    patch[section] = json!({});
                }
                patch[section][field] = value;
            }
        }
        Ok((patch, self.pinned))
    }
}

fn merge(row: &mut Value, patch: &Value) {
    for (key, value) in patch.as_object().expect("configuration patch is an object") {
        if matches!(key.as_str(), "memory" | "delegation") && value.is_object() {
            if row[key].is_null() {
                row[key] = json!({});
            }
            row[key]
                .as_object_mut()
                .expect("stored section is an object")
                .extend(value.as_object().unwrap().clone());
        } else {
            row[key] = value.clone();
        }
    }
}

fn writable(mut row: Value) -> Value {
    // GET returns a presentation row. Only forward configuration accepted by
    // the bridge's strict Bot decoder, preserving omitted fields and JSON null.
    row.as_object_mut().expect("bot configuration object").retain(|key, _| {
        matches!(key.as_str(),
            "id" | "name" | "avatar" | "banner" | "persona" | "tagline" | "skills"
            | "template" | "outbound" | "backend_key" | "model" | "permission_ceiling"
            | "default_cwd" | "workspaces" | "auto_workspace_binding"
            | "dismissed_workspaces" | "policies" | "delegation" | "memory" | "evolution")
    });
    row
}

fn upsert(row: Value, pinned: Option<bool>) -> Value {
    let mut change = json!({"action":"upsert","bot":writable(row)});
    if let Some(pinned) = pinned {
        change["pinned"] = json!(pinned);
    }
    change
}

fn portable(mut row: Value) -> Value {
    let pinned = row["pinned"].clone();
    row = writable(row);
    row["pinned"] = pinned;
    row
}

fn show(value: &Value, machine: bool) -> Result<()> {
    if machine {
        println!("{}", serde_json::to_string_pretty(value)?);
    } else if let Some(rows) = value.as_array() {
        if rows.is_empty() {
            println!("No entries.");
        }
        for row in rows {
            if row["backend_key"].is_string() {
                println!(
                    "{} ({}) | {} / {} | permission {} | cwd {} | {} workspaces | pinned {} | delegation {} | memory {} | auto-recall {}",
                    field(row, "name"),
                    field(row, "id"),
                    field(row, "backend_key"),
                    field(row, "model"),
                    field(row, "permission_ceiling"),
                    field(row, "default_cwd"),
                    row["workspaces"].as_array().map_or(0, Vec::len),
                    field(row, "pinned"),
                    field(&row["delegation"], "enabled"),
                    field(&row["memory"], "enabled"),
                    field(&row["memory"], "autoRecall")
                );
            } else {
                show(row, false)?;
            }
        }
    } else if let Some(fields) = value.as_object() {
        for (key, value) in fields {
            println!(
                "{key:<20} {}",
                value
                    .as_str()
                    .map_or_else(|| value.to_string(), str::to_owned)
            );
        }
    } else {
        println!(
            "{}",
            value
                .as_str()
                .map_or_else(|| value.to_string(), str::to_owned)
        );
    }
    Ok(())
}

fn field<'a>(row: &'a Value, key: &str) -> &'a str {
    match &row[key] {
        Value::String(text) => text,
        Value::Bool(true) => "on",
        Value::Bool(false) => "off",
        _ => "inherited",
    }
}

fn schedules(data: &Value, id: &str) -> Vec<Value> {
    data["watches"].as_array().into_iter().flatten()
        .filter(|row| row["bot"] == id && row["spec"]["on"]["topic"] == "schedule")
        .map(|row| json!({
            "id":row["id"], "name":row["spec"]["name"], "cron":row["spec"]["on"]["match"]["cron"],
            "instructions":row["spec"]["do"], "enabled":row["enabled"],
            "permission":row["spec"]["policy"]["permission"], "notify":row["spec"]["policy"]["notify"],
        })).collect()
}

async fn save(
    store: &Store,
    edit: impl FnMut(&[Value]) -> Result<Value>,
    prepare: bool,
    notify: bool,
    machine: bool,
) -> Result<()> {
    let reply = store.change(edit).await?;
    let id = reply["saved_id"]
        .as_str()
        .context("missing saved partner ID")?;
    let rows = reply["bots"].as_array().context("missing saved roster")?;
    let mut bot = by_id(rows, id)?.clone();
    if prepare && bot["default_cwd"].is_null() {
        if let Err(error) = store
            .change(|_| Ok(json!({"action":"prepare_home","id":id})))
            .await
        {
            bot["warnings"] = json!([format!(
                "Partner saved; could not prepare its home: {error}"
            )]);
            eprintln!("{}", bot["warnings"][0].as_str().unwrap_or_default());
        }
    }
    if notify && !bot["main_session"].is_null() && store.local.is_none() {
        let warning =
            "Partner saved. Use Sync main session in Kode to refresh the running session.";
        match store
            .http(
                Method::POST,
                ROSTER,
                Some(json!({"action":"notify_main","id":id})),
            )
            .await
        {
            Ok(result) if result["synced"] == true => {}
            _ => {
                bot["session_sync_warning"] = json!(warning);
                if !machine {
                    eprintln!("{warning}");
                }
            }
        }
    }
    show(&bot, machine)
}

pub(crate) async fn run(
    bridge: Bridge,
    remote: bool,
    command: Command,
    machine: bool,
) -> Result<()> {
    let store = Store::connect(bridge, remote).await?;
    match command {
        Command::List => show(&json!(store.roster().await?.1), machine),
        Command::Show { bot } => {
            let mut row = find(&store.roster().await?.1, &bot)?.clone();
            let id = row["id"].as_str().context("missing bot ID")?;
            match store.watches(None).await {
                Ok(data) => row["schedules"] = json!(schedules(&data, id)),
                Err(error) => row["schedule_error"] = json!(error.to_string()),
            }
            show(&row, machine)
        }
        Command::Create { name, config } => {
            let (patch, pinned) = config.patch(&store)?;
            let mut row = json!({"name":name,"backend_key":"codex"});
            merge(&mut row, &patch);
            save(
                &store,
                |_| Ok(upsert(row.clone(), pinned)),
                true,
                false,
                machine,
            )
            .await
        }
        Command::Update {
            bot,
            name,
            config,
            notify_session,
        } => {
            let id = target_id(&store, &bot).await?;
            let (mut patch, pinned) = config.patch(&store)?;
            if let Some(name) = name {
                patch["name"] = json!(name);
            }
            save(
                &store,
                |rows| {
                    let mut row = by_id(rows, &id)?.clone();
                    merge(&mut row, &patch);
                    Ok(upsert(row, pinned))
                },
                false,
                notify_session,
                machine,
            )
            .await
        }
        Command::Delete { bot, yes } => {
            let rows = store.roster().await?.1;
            let row = find(&rows, &bot)?;
            let id = field(row, "id");
            if !yes {
                ensure!(
                    io::stdin().is_terminal(),
                    "pass --yes to delete a partner noninteractively"
                );
                eprint!("Delete {} ({id})? [y/N] ", field(row, "name"));
                let mut response = String::new();
                io::stdin().read_line(&mut response)?;
                ensure!(
                    matches!(response.trim(), "y" | "Y" | "yes"),
                    "delete cancelled"
                );
            }
            let result = store
                .change(|_| Ok(json!({"action":"delete","id":id})))
                .await?;
            show(
                &json!({"deleted":id,"warnings":result["warnings"]}),
                machine,
            )
        }
        Command::Workspace { command } => workspace(&store, command, machine).await,
        Command::Role { command } => role(&store, command, machine).await,
        Command::Schedule { command } => schedule(&store, command, machine).await,
        Command::Export { bot, output } => {
            let definition = portable(find(&store.roster().await?.1, &bot)?.clone());
            let mut text = serde_json::to_string_pretty(&definition)?;
            text.push('\n');
            match output {
                Some(path) => fs::write(path, text)?,
                None => print!("{text}"),
            }
            Ok(())
        }
        Command::Apply {
            file,
            notify_session,
        } => {
            let content = if file == Path::new("-") {
                let mut input = String::new();
                io::stdin().read_to_string(&mut input)?;
                input
            } else {
                fs::read_to_string(file)?
            };
            let definition: Bot =
                serde_json::from_str(&content).context("invalid partner definition")?;
            let mut row = portable(json!(definition));
            // Optional fields omitted by the serializer represent cleared overrides.
            for key in ["delegation", "memory", "workspaces"] {
                if row.get(key).is_none() {
                    row[key] = if key == "workspaces" {
                        json!([])
                    } else {
                        Value::Null
                    };
                }
            }
            save(&store, |rows| {
                let by_id = rows.iter().find(|entry| entry["id"] == row["id"]);
                let by_name: Vec<_> = rows.iter().filter(|entry| entry["name"] == definition.name.trim()).collect();
                let existing = match (by_id, by_name.as_slice()) {
                    (Some(entry), _) => Some(entry),
                    (None, [entry]) => Some(*entry),
                    (None, []) => None,
                    (None, _) => bail!("ambiguous partner {:?}; use one of: {}", definition.name,
                        by_name.iter().filter_map(|entry| entry["id"].as_str()).collect::<Vec<_>>().join(", ")),
                };
                let mut desired = row.clone();
                desired["id"] = existing.map_or(json!(""), |entry| entry["id"].clone());
                if let Some(existing) = existing {
                    let mut current = portable(existing.clone());
                    for (key, value) in [("delegation", Value::Null), ("memory", Value::Null), ("workspaces", json!([]))] {
                        if current.get(key).is_none() {
                            current[key] = value;
                        }
                    }
                    if current == desired {
                        return Ok(json!({"action":"unchanged","result":{"saved_id":existing["id"],"bots":[existing]}}));
                    }
                }
                Ok(upsert(desired, Some(definition.pinned)))
            }, true, notify_session, machine).await
        }
    }
}

async fn target_id(store: &Store, target: &str) -> Result<String> {
    Ok(find(&store.roster().await?.1, target)?["id"]
        .as_str()
        .context("missing bot ID")?
        .to_owned())
}

async fn workspace(store: &Store, command: Workspace, machine: bool) -> Result<()> {
    let (bot, path, action) = match command {
        Workspace::List { bot } => {
            let rows = store.roster().await?.1;
            let row = find(&rows, &bot)?;
            return show(
                &json!({"default_cwd":row["default_cwd"],"workspaces":workspaces(row)?}),
                machine,
            );
        }
        Workspace::Add { bot, path } => (bot, path, "add"),
        Workspace::Remove { bot, path } => (bot, path, "remove"),
        Workspace::SetDefault { bot, path } => (bot, path, "set-default"),
    };
    let id = target_id(store, &bot).await?;
    let path = store.path(&path)?;
    save(
        store,
        |rows| {
            let mut row = by_id(rows, &id)?.clone();
            if action == "set-default" {
                row["default_cwd"] = json!(path);
            } else {
                let mut paths = workspaces(&row)?;
                if action == "add" {
                    paths.push(path.clone());
                } else {
                    paths.retain(|existing| {
                        store.path(existing).as_deref().ok() != Some(path.as_str())
                    });
                }
                row["workspaces"] = json!(paths);
            }
            Ok(upsert(row, None))
        },
        false,
        false,
        machine,
    )
    .await
}

fn workspaces(row: &Value) -> Result<Vec<String>> {
    match row.get("workspaces") {
        Some(value) => Ok(serde_json::from_value(value.clone())?),
        None => Ok(Vec::new()),
    }
}

struct RoleUpsertPatch {
    name: Option<String>,
    description: Option<String>,
    target_kind: Option<String>,
    target_bot: Option<String>,
    bot_session_mode: Option<String>,
    profile_id: Option<String>,
    model: Option<String>,
    reasoning_effort: Option<String>,
}

fn apply_role_edit(
    rows: &[Value],
    owner_id: &str,
    selector: &RoleSelector,
    new_id: &str,
    patch: Option<&RoleUpsertPatch>,
) -> Result<Value> {
    let mut row = by_id(rows, owner_id)?.clone();
    if row["delegation"].is_null() {
        row["delegation"] = json!({"roles":[]});
    }
    let roles = row["delegation"]["roles"]
        .as_array_mut()
        .context("invalid delegation roles")?;
    let indices: Vec<_> = roles
        .iter()
        .enumerate()
        .filter(|(_, role)| {
            if let Some(id) = &selector.id {
                role["id"] == *id
            } else {
                selector
                    .name
                    .as_ref()
                    .is_some_and(|name| role["name"] == *name)
            }
        })
        .map(|(i, _)| i)
        .collect();
    ensure!(indices.len() <= 1, "ambiguous role name; use --id");
    match (patch, indices.first().copied()) {
        (None, Some(i)) => {
            roles.remove(i);
        }
        (None, None) => bail!("unknown delegation role"),
        (Some(patch), index) => {
            let mut role = index.map_or_else(
                || json!({"id":selector.id.as_ref().unwrap_or(&new_id.to_owned()),"enabled":true}),
                |i| roles[i].clone(),
            );
            let existing_is_bot = role["targetKind"].as_str() == Some("bot");
            let effective_kind = match patch.target_kind.as_deref() {
                Some("agent") => {
                    ensure!(
                        patch.target_bot.is_none(),
                        "--bot cannot be combined with --target-kind agent"
                    );
                    ensure!(
                        patch.bot_session_mode.is_none(),
                        "--bot-session-mode cannot be combined with --target-kind agent"
                    );
                    "agent"
                }
                Some("bot") => "bot",
                None if patch.target_bot.is_some() => "bot",
                None if existing_is_bot => "bot",
                None => {
                    ensure!(
                        patch.bot_session_mode.is_none(),
                        "--bot-session-mode requires --target-kind bot or --bot <name|id>"
                    );
                    "agent"
                }
                Some(other) => bail!("invalid target kind {other:?}"),
            };

            if let Some(name) = &patch.name {
                role["name"] = json!(name);
            }
            if let Some(description) = &patch.description {
                role["description"] = json!(description);
            }

            if effective_kind == "bot" {
                ensure!(
                    patch.profile_id.is_none()
                        && patch.model.is_none()
                        && patch.reasoning_effort.is_none(),
                    "partner delegation roles cannot be combined with --profile-id, --model, or --reasoning-effort"
                );
                if let Some(target_ref) = &patch.target_bot {
                    let target = find(rows, target_ref).map_err(|err| {
                        let msg = err.to_string();
                        if msg.contains("unknown partner") {
                            anyhow::anyhow!("{msg} (ERR_BOT_UNAVAILABLE)")
                        } else {
                            err
                        }
                    })?;
                    let resolved_id = target["id"]
                        .as_str()
                        .context("missing target partner ID")?;
                    ensure!(
                        resolved_id != owner_id,
                        "cannot delegate role to partner itself (ERR_SELF_DELEGATION)"
                    );
                    role["botId"] = json!(resolved_id);
                }
                role["targetKind"] = json!("bot");
                if let Some(mode) = &patch.bot_session_mode {
                    role["botSessionMode"] = json!(mode);
                } else if role.get("botSessionMode").is_none() {
                    role["botSessionMode"] = json!("child");
                }
                if let Some(obj) = role.as_object_mut() {
                    for stale in ["profileId", "model", "reasoningEffort", "fast", "modelConfig"] {
                        obj.remove(stale);
                    }
                }
                ensure!(
                    role["botId"].is_string(),
                    "bot delegation roles require --bot <name|id>"
                );
                if index.is_none() {
                    ensure!(
                        role["name"].is_string()
                            && role["description"].is_string()
                            && role["botId"].is_string(),
                        "new bot roles require --name, --description and --bot"
                    );
                    roles.push(role);
                } else if let Some(i) = index {
                    roles[i] = role;
                }
            } else {
                if patch.target_kind.as_deref() == Some("agent") {
                    role["targetKind"] = json!("agent");
                }
                if let Some(obj) = role.as_object_mut() {
                    obj.remove("botId");
                    obj.remove("botSessionMode");
                }
                if let Some(profile_id) = &patch.profile_id {
                    role["profileId"] = json!(profile_id);
                }
                if let Some(model) = &patch.model {
                    role["model"] = json!(model);
                }
                if let Some(reasoning_effort) = &patch.reasoning_effort {
                    role["reasoningEffort"] = json!(reasoning_effort);
                }
                if index.is_none() {
                    ensure!(
                        role["name"].is_string()
                            && role["description"].is_string()
                            && role["profileId"].is_string(),
                        "new roles require --name, --description and --profile-id"
                    );
                    roles.push(role);
                } else if let Some(i) = index {
                    roles[i] = role;
                }
            }
        }
    }
    Ok(upsert(row, None))
}

async fn role(store: &Store, command: Role, machine: bool) -> Result<()> {
    let (bot, selector, patch) = match command {
        Role::List { bot } => {
            let rows = store.roster().await?.1;
            let row = find(&rows, &bot)?;
            return show(
                &json!(
                    row["delegation"]["roles"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default()
                ),
                machine,
            );
        }
        Role::Remove { bot, selector } => (bot, selector, None),
        Role::Upsert {
            bot,
            selector,
            description,
            target_kind,
            target_bot,
            bot_session_mode,
            profile_id,
            model,
            reasoning_effort,
        } => (
            bot,
            selector.clone(),
            Some(RoleUpsertPatch {
                name: selector.name,
                description,
                target_kind,
                target_bot,
                bot_session_mode,
                profile_id,
                model,
                reasoning_effort,
            }),
        ),
    };
    let id = target_id(store, &bot).await?;
    let new_id = format!("role-{}", uuid::Uuid::new_v4().simple());
    save(
        store,
        |rows| apply_role_edit(rows, &id, &selector, &new_id, patch.as_ref()),
        false,
        false,
        machine,
    )
    .await
}

async fn schedule(store: &Store, command: Schedule, machine: bool) -> Result<()> {
    let target = match &command {
        Schedule::List { bot } | Schedule::Upsert { bot, .. } | Schedule::Remove { bot, .. } => bot,
    };
    let rows = store.roster().await?.1;
    let bot = find(&rows, target)?;
    let id = bot["id"].as_str().context("missing bot ID")?;
    let data = store.watches(None).await?;
    let current = schedules(&data, id);
    match command {
        Schedule::List { .. } => show(&json!(current), machine),
        Schedule::Remove { id, .. } => {
            ensure!(
                current.iter().any(|row| row["id"] == id),
                "unknown schedule for this partner"
            );
            store
                .watches(Some(json!({"action":"delete","id":id})))
                .await?;
            show(&json!({"deleted":id}), machine)
        }
        Schedule::Upsert {
            id: watch,
            name,
            cron,
            instructions,
            instructions_file,
            enabled,
            permission,
            notify,
            ..
        } => {
            let existing = if let Some(watch) = watch.as_deref() {
                Some(
                    current
                        .iter()
                        .find(|row| row["id"] == watch)
                        .context("unknown schedule for this partner")?,
                )
            } else {
                let matches: Vec<_> = current.iter().filter(|row| row["name"] == name).collect();
                ensure!(matches.len() <= 1, "ambiguous schedule name; use --id");
                matches.first().copied()
            };
            let permission = permission
                .as_deref()
                .or_else(|| existing.and_then(|row| row["permission"].as_str()))
                .unwrap_or("plan");
            let permission =
                bots::effective_permission(Some(permission), field(bot, "permission_ceiling"))?;
            let notify = notify
                .as_deref()
                .or_else(|| existing.and_then(|row| row["notify"].as_str()))
                .unwrap_or("attention");
            let enabled = enabled
                .or_else(|| existing.and_then(|row| row["enabled"].as_bool()))
                .unwrap_or(true);
            let instructions =
                text_or_file(instructions, instructions_file)?.context("missing instructions")?;
            let watch_id = existing.and_then(|row| row["id"].as_str());
            let mut spec = data["watches"].as_array().into_iter().flatten()
                .find(|row| watch_id.is_some_and(|id| row["id"] == id))
                .map(|row| row["spec"].clone())
                .unwrap_or_else(|| json!({"on":{"topic":"schedule"},"policy":{
                    "coalesce_secs":0,"max_runs_per_hour":2,"carry_last_summary":true,"report_to_main":true
                }}));
            spec["name"] = json!(name);
            spec["do"] = json!(instructions);
            spec["on"]["match"]["cron"] = json!(cron);
            spec["policy"]["permission"] = json!(permission);
            spec["policy"]["notify"] = json!(notify);
            let result = store
                .watches(Some(json!({
                    "action":"upsert","bot":id,"id":watch_id,"spec":spec,"enabled":enabled,
                })))
                .await?;
            let saved = result["saved"]
                .as_str()
                .context("missing saved schedule ID")?;
            let updated = schedules(&result, id);
            show(
                updated
                    .iter()
                    .find(|row| row["id"] == saved)
                    .context("missing saved schedule")?,
                machine,
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evolution_from_show_can_round_trip_through_bot_update() {
        let shown = json!({"id":"kit","name":"Kit","backend_key":"claude","revision":1,
            "evolution":{"charter":"Review coverage","trust_overrides":{"test_gap":"L2"}}});
        let write = writable(shown.clone());
        assert_eq!(write["evolution"], shown["evolution"]);
        assert!(write.get("revision").is_none());
    }

    #[test]
    fn exact_id_precedes_name_and_duplicate_names_report_ids() {
        let rows = vec![
            json!({"id":"bot_a","name":"Reviewer"}),
            json!({"id":"bot_b","name":"Reviewer"}),
            json!({"id":"bot_c","name":"bot_a"}),
        ];
        assert_eq!(find(&rows, "bot_a").unwrap()["id"], "bot_a");
        let error = find(&rows, "Reviewer").unwrap_err().to_string();
        assert!(error.contains("bot_a") && error.contains("bot_b"));
        assert!(by_id(&rows, "Reviewer").is_err());
    }

    #[test]
    fn patch_preserves_unmentioned_overrides_and_clears_explicit_nulls() {
        let mut row = json!({
            "model":"example-model",
            "delegation":{"roles":[{"id":"review"}],"triggerPrompt":"Current"},
            "memory":{"enabled":true,"autoRecall":true},
        });
        merge(
            &mut row,
            &json!({"model":null,"memory":{"autoRecall":false},"delegation":{"triggerPrompt":null}}),
        );
        assert_eq!(
            row,
            json!({
                "model":null,
                "delegation":{"roles":[{"id":"review"}],"triggerPrompt":null},
                "memory":{"enabled":true,"autoRecall":false},
            })
        );
    }

    #[test]
    fn role_upsert_resolves_partner_target_and_enforces_guards() {
        let rows = vec![
            json!({"id":"bot_arch","name":"主架构师","backend_key":"codex","delegation":{"roles":[
                {"id":"legacy","name":"旧职责","description":"Old","profileId":"builtin-codex","model":"gpt-5.3-codex","enabled":true}
            ]}}),
            json!({"id":"bot_design","name":"小艺（设计）","backend_key":"claude"}),
        ];

        // Passing --bot infers targetKind=bot and defaults botSessionMode=child, resolving by partner name.
        let selector = RoleSelector { id: Some("ui-review".into()), name: Some("UI 走查".into()) };
        let patch = RoleUpsertPatch {
            name: Some("UI 走查".into()),
            description: Some("检查暗色主题对比度".into()),
            target_kind: None,
            target_bot: Some("小艺（设计）".into()),
            bot_session_mode: None,
            profile_id: None,
            model: None,
            reasoning_effort: None,
        };
        let saved = apply_role_edit(&rows, "bot_arch", &selector, "role-new", Some(&patch)).unwrap();
        let added = saved["bot"]["delegation"]["roles"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == "ui-review")
            .unwrap();
        assert_eq!(added["targetKind"], "bot");
        assert_eq!(added["botId"], "bot_design");
        assert_eq!(added["botSessionMode"], "child");
        assert!(added.get("profileId").is_none());

        // Switching an existing agent role to bot target clears stale agent/model fields and applies --bot-session-mode main.
        let switch_selector = RoleSelector { id: Some("legacy".into()), name: None };
        let switch_patch = RoleUpsertPatch {
            name: None,
            description: None,
            target_kind: Some("bot".into()),
            target_bot: Some("bot_design".into()),
            bot_session_mode: Some("main".into()),
            profile_id: None,
            model: None,
            reasoning_effort: None,
        };
        let switched = apply_role_edit(&rows, "bot_arch", &switch_selector, "role-new", Some(&switch_patch)).unwrap();
        let updated = switched["bot"]["delegation"]["roles"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == "legacy")
            .unwrap();
        assert_eq!(updated["targetKind"], "bot");
        assert_eq!(updated["botId"], "bot_design");
        assert_eq!(updated["botSessionMode"], "main");
        assert!(updated.get("profileId").is_none());
        assert!(updated.get("model").is_none());

        // Self-delegation -> ERR_SELF_DELEGATION.
        let self_patch = RoleUpsertPatch {
            name: Some("Self".into()),
            description: Some("Loop".into()),
            target_kind: Some("bot".into()),
            target_bot: Some("主架构师".into()),
            bot_session_mode: None,
            profile_id: None,
            model: None,
            reasoning_effort: None,
        };
        assert!(
            apply_role_edit(&rows, "bot_arch", &selector, "role-new", Some(&self_patch))
                .unwrap_err()
                .to_string()
                .contains("ERR_SELF_DELEGATION")
        );

        // Missing target bot -> ERR_BOT_UNAVAILABLE.
        let missing_patch = RoleUpsertPatch {
            name: Some("Missing".into()),
            description: Some("Gone".into()),
            target_kind: Some("bot".into()),
            target_bot: Some("不存在的伙伴".into()),
            bot_session_mode: None,
            profile_id: None,
            model: None,
            reasoning_effort: None,
        };
        assert!(
            apply_role_edit(&rows, "bot_arch", &selector, "role-new", Some(&missing_patch))
                .unwrap_err()
                .to_string()
                .contains("ERR_BOT_UNAVAILABLE")
        );

        // Default agent mode without --target-kind stays backward compatible.
        let agent_patch = RoleUpsertPatch {
            name: Some("Impl".into()),
            description: Some("Code".into()),
            target_kind: None,
            target_bot: None,
            bot_session_mode: None,
            profile_id: Some("builtin-codex".into()),
            model: Some("gpt-5.3-codex".into()),
            reasoning_effort: Some("high".into()),
        };
        let agent_saved = apply_role_edit(&rows, "bot_arch", &selector, "role-new", Some(&agent_patch)).unwrap();
        let agent_role = agent_saved["bot"]["delegation"]["roles"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == "ui-review")
            .unwrap();
        assert_eq!(agent_role["profileId"], "builtin-codex");
        assert!(agent_role.get("botId").is_none());
    }
}
