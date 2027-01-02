//! Real HTTP tests: an isolated hub, a scripted GUI runtime host on the same
//! runtime mailbox, and extension tokens minted through the admin route.
use super::super::{Config, Hub};
use crate::runtime::Publication;
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::sync::Arc;

mod bot_settings;

const ADMIN: &str = "admin-test";
const BOOT: &str = "gui-test-boot";

struct Server {
    hub: Arc<Hub>,
    ctx: Arc<crate::Ctx>,
    url: String,
    task: tokio::task::JoinHandle<()>,
    _root: tempfile::TempDir,
}
impl Drop for Server {
    fn drop(&mut self) {
        self.hub.shutdown();
        self.task.abort();
    }
}

async fn server() -> Server {
    let server = unstarted_server().await;
    server.hub.start();
    server
}

async fn unstarted_server() -> Server {
    let root = tempfile::tempdir().unwrap();
    let ctx = crate::build_test_ctx(Default::default(), ADMIN.into());
    let hub = Hub::open_with_agent_home(
        Config {
            node_id: "ext-test".into(),
            database: root.path().join("messages.sqlite"),
            peers: vec![],
        },
        &ctx,
        root.path().join("agent-home"),
    )
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let router = hub.router();
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    Server {
        hub,
        ctx,
        url,
        task,
        _root: root,
    }
}

fn publish(ctx: &Arc<crate::Ctx>, status: &str, events: Value) -> Value {
    publish_as(ctx, "gui:1:1", "claude", status, events)
}

fn publish_as(ctx: &Arc<crate::Ctx>, native: &str, backend: &str, status: &str, events: Value) -> Value {
    let publication: Publication = serde_json::from_value(json!({
        "runtime":"gui","boot_id":BOOT,
        "sessions":[{"session_id":native,"dto":{"title":"Fixture","backend_key":backend,"status":status},"events":events}]
    }))
    .unwrap();
    ctx.runtimes.publish(ctx, publication).unwrap()
}

#[derive(Default)]
struct Recorded {
    creates: Vec<Value>,
    inputs: Vec<String>,
}

/// Answers `create_session` and `input` like the GUI runtime does: Claude
/// takes a persona as its system prompt, Codex does not.
fn host(ctx: Arc<crate::Ctx>, recorded: Arc<Mutex<Recorded>>) -> tokio::task::JoinHandle<()> {
    host_with_prompt_settle(ctx, recorded, true)
}

fn host_with_prompt_settle(
    ctx: Arc<crate::Ctx>,
    recorded: Arc<Mutex<Recorded>>,
    settle_at_prompt: bool,
) -> tokio::task::JoinHandle<()> {
    let empty: Publication =
        serde_json::from_value(json!({"runtime":"gui","boot_id":BOOT,"sessions":[]})).unwrap();
    ctx.runtimes.publish(&ctx, empty).unwrap();
    tokio::spawn(async move {
        loop {
            let batch = ctx.runtimes.claim_wait("gui", BOOT, std::time::Duration::from_secs(5)).await.unwrap();
            for command in batch["commands"].as_array().unwrap() {
                let value = match command["kind"].as_str().unwrap() {
                    kind @ ("create_session" | crate::mobile_setup::PARTNER_CREATE_SESSION) => {
                        let payload = command["payload"].clone();
                        if kind == crate::mobile_setup::PARTNER_CREATE_SESSION {
                            assert_eq!(payload["bot_runtime"]["child"], false);
                        } else if payload.get("bot_runtime").is_some() {
                            assert_eq!(payload["bot_runtime"]["child"], true);
                        }
                        let native = {
                            let mut recorded = recorded.lock();
                            recorded.creates.push(payload.clone());
                            format!("gui:1:{}", recorded.creates.len())
                        };
                        let backend = payload["backend_key"].as_str().unwrap().to_owned();
                        let mapped = publish_as(&ctx, &native, &backend, "starting", json!([]));
                        let mut dto = ctx.runtimes.snapshot(mapped["sessions"][0]["id"].as_u64().unwrap()).unwrap();
                        dto["id"] = mapped["sessions"][0]["id"].clone();
                        if payload["system_prompt"].is_string() {
                            dto["system_prompt"] = json!(if backend == "codex" { "unsupported" } else { "applied" });
                        }
                        if settle_at_prompt {
                            let ctx = ctx.clone();
                            // The CLI settles at its prompt a moment after spawning.
                            tokio::spawn(async move {
                                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                                publish_as(&ctx, &native, &backend, "idle", json!([]));
                            });
                        }
                        dto
                    }
                    "input" => {
                        recorded.lock().inputs.push(command["payload"]["text"].as_str().unwrap().into());
                        json!({"accepted":true})
                    }
                    other => panic!("unexpected runtime command {other}"),
                };
                ctx.runtimes.settle("gui", BOOT, command["id"].as_str().unwrap(), json!({"value":value})).unwrap();
            }
        }
    })
}

async fn grant(s: &Server, extension: &str, capabilities: &[&str]) -> String {
    grant_with_tools(s, extension, capabilities, json!([])).await
}

async fn grant_with_tools(s: &Server, extension: &str, capabilities: &[&str], tools: Value) -> String {
    let response: Value = reqwest::Client::new()
        .post(format!("{}/api/v1/messaging/extensions/grants", s.url))
        .bearer_auth(ADMIN)
        .json(&json!({"extension_id":extension,"capabilities":capabilities,"agent_tools":tools}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    response["token"].as_str().unwrap().into()
}

async fn wait_for(s: &Server, token: &str, kind: &str) -> Value {
    wait_for_in(s, token, kind, "").await
}

async fn wait_for_in(s: &Server, token: &str, kind: &str, filter: &str) -> Value {
    for _ in 0..200 {
        let page: Value = reqwest::Client::new()
            .get(format!("{}/api/ext/v1/events?after=0{filter}", s.url))
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if let Some(event) = page["events"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["kind"] == kind)
        {
            return event.clone();
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("no {kind} event")
}

#[tokio::test]
async fn grants_are_admin_only_scoped_and_replaced_on_reissue() {
    let s = server().await;
    let client = reqwest::Client::new();
    let grants = format!("{}/api/v1/messaging/extensions/grants", s.url);
    let unknown = client
        .post(&grants)
        .bearer_auth(ADMIN)
        .json(&json!({"extension_id":"demo","capabilities":["workbench"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(unknown.status(), 400);
    let first = grant(&s, "demo", &["events.subscribe"]).await;
    let forged = client
        .post(&grants)
        .bearer_auth(&first)
        .json(&json!({"extension_id":"demo","capabilities":[]}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        forged.status(),
        403,
        "an extension token cannot mint grants"
    );
    let hello: Value = client
        .get(format!("{}/api/ext/v1/hello", s.url))
        .bearer_auth(&first)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(hello["extension_id"], "demo");
    assert_eq!(hello["capabilities"], json!(["events.subscribe"]));
    assert_eq!(hello["protocol"], kode_protocol::PROTOCOL_NAME);
    assert_eq!(hello["protocol_version"], 1);
    assert_eq!(hello["protocol_generation"], kode_protocol::PROTOCOL_GENERATION);
    assert_eq!(hello["api_version"], 1);
    assert_eq!(hello["node_id"], "ext-test");
    assert_eq!(hello["server_kind"], "rust-bridge");
    assert!(hello["event_cursor"].is_u64());
    assert!(hello["features"]
        .as_array()
        .unwrap()
        .contains(&json!(kode_protocol::FEATURE_STREAM_MISSED)));
    let denied = client
        .post(format!("{}/api/ext/v1/sessions", s.url))
        .bearer_auth(&first)
        .json(&json!({"backend_key":"claude","cwd":"/tmp","idempotency_key":"k"}))
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), 403);
    let second = grant(&s, "demo", &["events.subscribe"]).await;
    let stale = client
        .get(format!("{}/api/ext/v1/hello", s.url))
        .bearer_auth(&first)
        .send()
        .await
        .unwrap();
    assert_eq!(stale.status(), 401, "reissuing revokes the previous token");
    let admin_as_extension = client
        .get(format!("{}/api/ext/v1/hello", s.url))
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap();
    assert_eq!(
        admin_as_extension.status(),
        401,
        "the admin token is not an extension identity"
    );
    client
        .delete(format!("{grants}/demo"))
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let revoked = client
        .get(format!("{}/api/ext/v1/hello", s.url))
        .bearer_auth(&second)
        .send()
        .await
        .unwrap();
    assert_eq!(revoked.status(), 401);
}

#[tokio::test]
async fn owned_session_lifecycle_streams_turn_events_without_polling() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let all = [
        "sessions.create",
        "sessions.input",
        "sessions.interrupt",
        "events.subscribe",
    ];
    let token = grant(&s, "team", &all).await;
    let other = grant(&s, "intruder", &all).await;
    let client = reqwest::Client::new();

    let mut stream = client
        .get(format!(
            "{}/api/ext/v1/events/stream?kinds=session.turn_started,session.turn_completed",
            s.url
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(stream.headers()["content-type"], "text/event-stream");

    let body = json!({"backend_key":"claude","cwd":"/tmp","initial_input":"hello agent","labels":["team:call"],"meta":{"call_id":"c1"},"idempotency_key":"call-c1"});
    let created: Value = client
        .post(format!("{}/api/ext/v1/sessions", s.url))
        .bearer_auth(&token)
        .json(&body)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let id = created["session"]["id"].as_u64().unwrap();
    assert_eq!(created["session"]["ext"]["labels"], json!(["team:call"]));
    assert_eq!(created["initial_input"], "pending");
    let again: Value = client
        .post(format!("{}/api/ext/v1/sessions", s.url))
        .bearer_auth(&token)
        .json(&body)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        again, created,
        "a retried creation returns the first outcome"
    );
    let mut changed = body.clone();
    changed["cwd"] = json!("/var");
    let conflict = client
        .post(format!("{}/api/ext/v1/sessions", s.url))
        .bearer_auth(&token)
        .json(&changed)
        .send()
        .await
        .unwrap();
    assert_eq!(conflict.status(), 409);

    let delivered = wait_for(&s, &token, "session.input_result").await;
    assert_eq!(delivered["payload"]["status"], "delivered");
    assert_eq!(
        recorded.lock().inputs,
        ["hello agent"],
        "initial input waits for the prompt and is sent once"
    );

    for path in [
        format!("/api/ext/v1/sessions/{id}"),
        format!("/api/ext/v1/events?session={id}"),
    ] {
        let foreign = client
            .get(format!("{}{path}", s.url))
            .bearer_auth(&other)
            .send()
            .await
            .unwrap();
        assert_eq!(
            foreign.status(),
            404,
            "{path} must not reveal another extension's session"
        );
    }
    let foreign_input = client
        .post(format!("{}/api/ext/v1/sessions/{id}/input", s.url))
        .bearer_auth(&other)
        .json(&json!({"text":"x","idempotency_key":"x"}))
        .send()
        .await
        .unwrap();
    assert_eq!(foreign_input.status(), 404);
    let theirs: Value = client
        .get(format!("{}/api/ext/v1/sessions", s.url))
        .bearer_auth(&other)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(theirs["sessions"].as_array().unwrap().is_empty());
    let mine: Value = client
        .get(format!("{}/api/ext/v1/sessions?label=team:call", s.url))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mine["sessions"][0]["id"], id);

    publish(
        &s.ctx,
        "busy",
        json!([
            {"key":"s1","kind":"session.status","payload":{"status":"busy"}},
            {"key":"m1","kind":"message","payload":{"id":"m1","role":"assistant","text":"working","streaming":true}},
            {"key":"s2","kind":"session.status","payload":{"status":"idle"}},
            {"key":"s3","kind":"session.status","payload":{"status":"busy"}},
            {"key":"m2","kind":"message","payload":{"id":"m2","role":"assistant","text":"final answer"}},
            {"key":"s4","kind":"session.status","payload":{"status":"idle"}},
        ]),
    );

    let mut events = vec![];
    let mut text = String::new();
    let read = async {
        while let Some(chunk) = stream.chunk().await.unwrap() {
            text.push_str(&String::from_utf8_lossy(&chunk));
            while let Some(end) = text.find("\n\n") {
                let frame: String = text.drain(..end + 2).collect();
                if let Some(data) = frame.lines().find_map(|l| l.strip_prefix("data: ")) {
                    events.push(serde_json::from_str::<Value>(data).unwrap());
                }
            }
            if events.iter().any(|e| e["kind"] == "session.turn_completed") {
                break;
            }
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(10), read)
        .await
        .expect("turn completion pushed");
    let kinds: Vec<_> = events.iter().map(|e| e["kind"].as_str().unwrap()).collect();
    assert_eq!(
        kinds,
        ["session.turn_started", "session.turn_completed"],
        "an idle flicker inside the grace window is one turn"
    );
    let done = &events[1]["payload"];
    assert_eq!(done["turn_id"], events[0]["payload"]["turn_id"]);
    assert_eq!(done["final_message"]["text"], "final answer");
    assert_eq!(done["final_message"]["truncated"], false);
}

/// Old rosters could point a bot at a project with `default_cwd`; saves can no
/// longer set one, so tests that cover such bots seed the stored document.
async fn legacy_bot(s: &Server, bot: Value, cwd: impl serde::Serialize) -> Value {
    let created = bots(s, json!({"action":"upsert","bot":bot})).await;
    let id = created["saved_id"].clone();
    let doc = s.hub.store.document("bots").unwrap();
    let mut value = doc["value"].clone();
    for row in value["bots"].as_array_mut().unwrap() {
        if row["id"] == id {
            row["default_cwd"] = json!(cwd);
        }
    }
    s.hub.store.save_document("bots", doc["revision"].as_u64().unwrap(), value).unwrap();
    created
}

async fn bots(s: &Server, change: Value) -> Value {
    reqwest::Client::new()
        .post(format!("{}/api/v1/messaging/workbench/bots", s.url))
        .bearer_auth(ADMIN)
        .json(&change)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap()
}

#[tokio::test]
async fn bot_roster_projects_a_local_portrait_without_a_live_session() {
    let s = server().await;
    let path = s._root.path().join("portrait.jpeg");
    std::fs::write(&path, b"\xff\xd8\xffportrait").unwrap();
    bots(&s, json!({"action":"upsert","bot":{
        "name":"Kit","backend_key":"claude","avatar":path
    }})).await;
    let roster: Value = reqwest::Client::new()
        .get(format!("{}/api/v1/messaging/workbench/bots", s.url))
        .bearer_auth(ADMIN)
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let bot = &roster["bots"][0];
    assert_eq!(bot["avatar"], json!(path));
    assert_eq!(bot["avatar_image"]["mime"], "image/jpeg");
    assert!(roster["persona_prompts"].is_object());
    let mobile = crate::messaging::mobile_bot_roster(&s.hub).unwrap();
    assert_eq!(mobile["bots"][0]["avatar_image"], bot["avatar_image"]);
    assert!(mobile["bots"][0]["avatar"].is_null());
}

#[tokio::test]
async fn bot_upsert_identifies_the_saved_bot_and_gui_wake_uses_its_workspace() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let host = host(s.ctx.clone(), recorded.clone());
    let root = tempfile::tempdir().unwrap();
    let work = tempfile::tempdir().unwrap();
    let root_result = bots(&s, json!({"action":"set_root","root":root.path()})).await;
    assert!(root_result.get("saved_id").is_none());
    let first = bots(&s, json!({"action":"upsert","bot":{"name":"Other","backend_key":"claude"}})).await;
    let created = legacy_bot(&s, json!({"name":"Kit","backend_key":"claude"}), work.path()).await;
    let id = created["saved_id"].as_str().unwrap();
    assert_eq!(created["bots"][1]["id"], id);
    assert!(created.get("default_bot").is_none());
    assert_ne!(first["saved_id"], id);
    let renamed = bots(&s, json!({"action":"upsert","bot":{"id":id,"name":"Kit Updated","backend_key":"claude","default_cwd":work.path()}})).await;
    assert_eq!(renamed["saved_id"], id);
    assert_eq!(renamed["bots"][1]["default_cwd"], json!(work.path()), "an unchanged legacy default_cwd is kept on edits");
    let refused = reqwest::Client::new().post(format!("{}/api/v1/messaging/workbench/bots", s.url)).bearer_auth(ADMIN)
        .json(&json!({"action":"upsert","bot":{"name":"New","backend_key":"claude","default_cwd":work.path()}})).send().await.unwrap();
    assert_eq!(refused.status(), 400, "a new bot cannot point its main conversation at a project");
    assert!(refused.text().await.unwrap().contains("workspaces"));
    let roster: Value = reqwest::Client::new().get(format!("{}/api/v1/messaging/workbench/bots", s.url)).bearer_auth(ADMIN)
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(roster["workspaces"][id], json!(root.path().join(id)), "the main workspace is the bot home");
    assert_eq!(roster["homes"][id], roster["workspaces"][id]);
    let main = bots(&s, json!({"action":"set_main_session","id":id,"session":{"runtime":"gui","session_id":"unloaded-native-main"}})).await;
    assert!(main.get("saved_id").is_none());

    assert!(super::attention::post_to_main(&s.hub, id, "Fixture report".into(), "wake-test".into(), None));
    let payload = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if let Some(payload) = recorded.lock().creates.first().cloned() {
                break payload;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }).await.expect("GUI was asked to wake the unloaded main session");
    assert_eq!(payload["cwd"], json!(root.path().join(id)), "a legacy default_cwd no longer moves the main conversation");
    assert_eq!(payload["resume_session_uuid"], "unloaded-native-main");
    assert_eq!(payload["title"], "Kit Updated");
    assert!(root.path().join(id).is_dir());
    let agents = std::fs::read_to_string(root.path().join(id).join("AGENTS.md")).unwrap();
    assert!(agents.contains(crate::messaging::bot_prompt::PERSONA_BLOCK_START) && agents.contains("<kode-agent-persona name=\"Kit Updated\">"));
    assert!(agents.contains(work.path().to_str().unwrap()), "the legacy folder stays an associated workspace");
    assert!(std::fs::read_to_string(root.path().join(id).join("CLAUDE.md")).unwrap().contains("\n@AGENTS.md\n"));
    host.abort();
}

#[tokio::test]
async fn bot_sessions_carry_persona_scope_and_ceiling() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let client = reqwest::Client::new();
    let token = grant(&s, "team", &["sessions.create", "events.subscribe", "bots.read"]).await;
    let blind = grant(&s, "blind", &["sessions.create", "events.subscribe"]).await;
    let create = |token: &str, body: Value| {
        client.post(format!("{}/api/ext/v1/sessions", s.url)).bearer_auth(token.to_owned()).json(&body).send()
    };

    let root = tempfile::tempdir().unwrap();
    bots(&s, json!({"action":"set_root","root":root.path()})).await;
    let default_cwd = tempfile::tempdir().unwrap();
    let kit = legacy_bot(&s, json!({"name":"Kit","persona":"You review code.","backend_key":"claude","permission_ceiling":"default"}), default_cwd.path()).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    let kit_home = root.path().join(&kit_id);
    let rex = bots(&s, json!({"action":"upsert","bot":{"name":"Rex","persona":"You write tests.","backend_key":"codex","permission_ceiling":"plan"}})).await;
    let rex_id = rex["saved_id"].as_str().unwrap().to_owned();
    let old_alias = create(&token, json!({"bot":"default","idempotency_key":"old-alias"})).await.unwrap();
    assert_eq!(old_alias.status(), 404);
    assert!(old_alias.text().await.unwrap().contains("explicit bot id"));

    let listed: Value = client.get(format!("{}/api/ext/v1/bots", s.url)).bearer_auth(&token).send().await.unwrap().json().await.unwrap();
    assert_eq!(listed["bots"][0]["id"], kit_id);
    assert!(listed.get("default_bot").is_none());
    assert!(listed["bots"][0].get("default").is_none());
    assert!(listed["bots"][0].get("persona").is_none(), "extensions never read personas");
    let hidden = client.get(format!("{}/api/ext/v1/bots", s.url)).bearer_auth(&blind).send().await.unwrap();
    assert_eq!(hidden.status(), 403);
    assert_eq!(create(&blind, json!({"bot":kit_id,"idempotency_key":"b"})).await.unwrap().status(), 403);

    let over = create(&token, json!({"bot":kit_id,"permission_mode":"bypassPermissions","idempotency_key":"over"})).await.unwrap();
    assert_eq!(over.status(), 403, "asking above the ceiling is refused, not lowered");
    let other_agent = create(&token, json!({"bot":kit_id,"backend_key":"codex","idempotency_key":"agent"})).await.unwrap();
    assert_eq!(other_agent.status(), 400);

    let created: Value = create(&token, json!({"bot":kit_id,"initial_input":"Review src/lib.rs","labels":["team:call"],"idempotency_key":"kit-1"}))
        .await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let labels = created["session"]["ext"]["labels"].clone();
    assert_eq!(labels, json!(["team:call", format!("bot:{kit_id}")]));
    {
        let recorded = recorded.lock();
        let payload = &recorded.creates[0];
        assert_eq!((payload["backend_key"].as_str(), payload["cwd"].as_str(), payload["permission_mode"].as_str()), (Some("claude"), kit_home.to_str(), Some("default")), "a bot session without cwd runs in the bot home");
        let persona = payload["system_prompt"].as_str().unwrap();
        assert!(persona.contains("You review code.") && persona.contains(&format!("bot:{kit_id}")));
    }
    let kit_session = created["session"]["id"].as_u64().unwrap();
    wait_for_in(&s, &token, "session.input_result", &format!("&session={kit_session}")).await;
    assert_eq!(recorded.lock().inputs, ["Review src/lib.rs"], "a system prompt persona is not repeated as a message");
    assert!(std::fs::read_to_string(kit_home.join("AGENTS.md")).unwrap().contains("You review code."), "the home is prepared with its rule files");

    // Rex has no workspace of its own choosing: it gets a folder under the bots root.
    let own: Value = create(&token, json!({"bot":rex_id,"idempotency_key":"rex-0"})).await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let home = root.path().join(&rex_id);
    assert_eq!(recorded.lock().creates[1]["cwd"].as_str(), home.to_str());
    assert!(home.is_dir(), "the bot's folder is created on first use");
    wait_for_in(&s, &token, "session.input_result", &format!("&session={}", own["session"]["id"])).await;
    let rex_created: Value = create(&token, json!({"bot":rex_id,"cwd":"/var","initial_input":"Add tests","idempotency_key":"rex-1"}))
        .await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(recorded.lock().creates[2]["permission_mode"], "plan");
    let rex_session = rex_created["session"]["id"].as_u64().unwrap();
    wait_for_in(&s, &token, "session.input_result", &format!("&session={rex_session}")).await;
    let inputs = recorded.lock().inputs.clone();
    let last = inputs.last().unwrap();
    assert!(last.starts_with("<kode-agent-persona") && last.ends_with("\n\nAdd tests"), "Codex gets its persona in the first message: {last}");

    bots(&s, json!({"action":"delete","id":kit_id})).await;
    assert_eq!(create(&token, json!({"bot":kit_id,"idempotency_key":"after-delete"})).await.unwrap().status(), 404);
}

#[tokio::test]
async fn badges_and_notifications_reach_the_host_feed_with_badge_replay() {
    let s = server().await;
    let client = reqwest::Client::new();
    let token = grant(&s, "team", &["ui.notify"]).await;
    let silent = grant(&s, "silent", &["events.subscribe"]).await;
    let post = |token: &str, path: &str, body: Value| client.post(format!("{}/api/ext/v1/ui/{path}", s.url)).bearer_auth(token.to_owned()).json(&body).send();
    assert_eq!(post(&silent, "badge", json!({"panel":"team","count":1})).await.unwrap().status(), 403);
    post(&token, "badge", json!({"panel":"team","count":3})).await.unwrap().error_for_status().unwrap();
    let not_admin = client.get(format!("{}/api/v1/messaging/extensions/ui/stream", s.url)).bearer_auth(&token).send().await.unwrap();
    assert_eq!(not_admin.status(), 403, "only the host follows the feed");
    let mut feed = client.get(format!("{}/api/v1/messaging/extensions/ui/stream", s.url)).bearer_auth(ADMIN).send().await.unwrap().error_for_status().unwrap();
    post(&token, "notify", json!({"title":"@you in #general","body":"please review","panel":"team"})).await.unwrap().error_for_status().unwrap();
    assert_eq!(post(&token, "notify", json!({"title":" "})).await.unwrap().status(), 400);
    let mut text = String::new();
    let frames = sse_frames(&mut feed, &mut text, 3).await;
    assert_eq!(frames[0].2, json!({"type":"badge","extension":"team","panel":"team","count":3}), "a new follower gets the current badge first");
    assert_eq!(frames[1].0, "bot-notifications-snapshot");
    assert_eq!(frames[1].2["unread_by_bot"], json!({}));
    let (event, _, notice) = &frames[2];
    assert_eq!(event, "notify");
    assert_eq!(notice["extension"], "team");
    assert_eq!(notice["panel"], "team");
}


/// A CLI's session MCP for `native`, as Kode registers it.
fn session_token(s: &Server, native: &str, id: u64) -> String {
    let registration = s.hub.store.register(crate::messaging::model::RegisterRequest { session_id: native.into(), title: "t".into(), runtime: "dsh".into(), owner_token: None }).unwrap();
    s.hub.native.lock().insert(native.into(), id);
    registration.owner_token
}

#[tokio::test]
async fn extension_tools_reach_only_their_sessions_and_round_trip_through_the_extension() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let client = reqwest::Client::new();
    let grants = format!("{}/api/v1/messaging/extensions/grants", s.url);
    let tool = json!([{"name":"team_channel_post","description":"Post to the call's channel","inputSchema":{"type":"object","properties":{"text":{"type":"string"}}},"labels":["team:call"]}]);
    let without = client.post(&grants).bearer_auth(ADMIN).json(&json!({"extension_id":"team","capabilities":["sessions.create"],"agent_tools":tool})).send().await.unwrap();
    assert_eq!(without.status(), 400, "tools need tools.provide");
    let reserved = client.post(&grants).bearer_auth(ADMIN).json(&json!({"extension_id":"team","capabilities":["tools.provide"],"agent_tools":[{"name":"kode_sessions_send","description":"x"}]})).send().await.unwrap();
    assert_eq!(reserved.status(), 400, "Kode's own tool names are reserved");
    let token = grant_with_tools(&s, "team", &["sessions.create", "tools.provide"], tool).await;

    let created: Value = client.post(format!("{}/api/ext/v1/sessions", s.url)).bearer_auth(&token)
        .json(&json!({"backend_key":"claude","cwd":"/tmp","labels":["team:call"],"idempotency_key":"t1"}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let owned = session_token(&s, "gui:1:1", created["session"]["id"].as_u64().unwrap());
    let stranger = session_token(&s, "gui:9:9", 999_999);

    let listed: Value = client.get(format!("{}/api/v1/messaging/extensions/tools", s.url)).bearer_auth(&owned).send().await.unwrap().json().await.unwrap();
    assert_eq!(listed["tools"][0]["name"], "team_channel_post");
    let started = std::time::Instant::now();
    let none: Value = client.get(format!("{}/api/v1/messaging/extensions/tools", s.url)).bearer_auth(&stranger).send().await.unwrap().json().await.unwrap();
    assert!(none["tools"].as_array().unwrap().is_empty());
    assert!(started.elapsed() < std::time::Duration::from_millis(500), "sessions nobody owns answer at once");

    let worker = {
        let (url, token) = (s.url.clone(), token.clone());
        tokio::spawn(async move {
            let client = reqwest::Client::new();
            let batch: Value = client.get(format!("{url}/api/ext/v1/tools/next?wait=10")).bearer_auth(&token).send().await.unwrap().json().await.unwrap();
            let call = &batch["calls"][0];
            assert_eq!(call["name"], "team_channel_post");
            assert_eq!(call["session"]["labels"], json!(["team:call"]));
            let text = format!("posted: {}", call["arguments"]["text"].as_str().unwrap());
            client.post(format!("{url}/api/ext/v1/tools/{}/result", call["id"].as_str().unwrap())).bearer_auth(&token).json(&json!({"content":text})).send().await.unwrap().error_for_status().unwrap();
        })
    };
    let result: Value = client.post(format!("{}/api/v1/messaging/extensions/tools/call", s.url)).bearer_auth(&owned)
        .json(&json!({"name":"team_channel_post","arguments":{"text":"hello channel"}})).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(result, json!({"text":"posted: hello channel","is_error":false}));
    worker.await.unwrap();
    let foreign = client.post(format!("{}/api/v1/messaging/extensions/tools/call", s.url)).bearer_auth(&stranger)
        .json(&json!({"name":"team_channel_post","arguments":{}})).send().await.unwrap();
    assert_eq!(foreign.status(), 404, "a session the extension does not own cannot call its tools");
}

async fn watches(s: &Server, change: Value) -> Value {
    let response = reqwest::Client::new()
        .post(format!("{}/api/v1/messaging/workbench/watches", s.url))
        .bearer_auth(ADMIN)
        .json(&change)
        .send()
        .await
        .unwrap();
    let status = response.status();
    let body: Value = response.json().await.unwrap();
    assert!(status.is_success(), "{body}");
    body
}

async fn until<F: Fn(&Value) -> bool>(s: &Server, what: &str, ok: F) -> Value {
    let mut view = Value::Null;
    for _ in 0..200 {
        view = reqwest::Client::new()
            .get(format!("{}/api/v1/messaging/workbench/watches", s.url))
            .bearer_auth(ADMIN)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if ok(&view) {
            return view;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for {what}: {view}");
}

#[tokio::test]
async fn published_events_wake_a_bot_without_a_main_conversation_into_a_run_session() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let client = reqwest::Client::new();
    let work = tempfile::tempdir().unwrap();
    let kit = legacy_bot(&s, json!({"name":"Kit","persona":"You triage.","backend_key":"claude","permission_ceiling":"default"}), work.path()).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();

    let bad = client
        .post(format!("{}/api/v1/messaging/workbench/watches", s.url))
        .bearer_auth(ADMIN)
        .json(&json!({"action":"upsert","bot":kit_id,"spec":{"name":"x","on":{"topic":"fs.changed"},"do":"look"}}))
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), 400, "file watches need a workspace");

    watches(&s, json!({"action":"upsert","bot":kit_id,"spec":{"name":"Mentions","on":{"topic":"kode.team/mention","match":{"room":"general"}},"do":"Answer the mention.","policy":{"coalesce_secs":0,"permission":"acceptEdits"}}})).await;
    // Watches any finished turn: the run's own turn must not trigger it.
    watches(&s, json!({"action":"upsert","bot":kit_id,"spec":{"name":"Turns","on":{"topic":"session.turn_completed"},"do":"Summarize.","policy":{"coalesce_secs":0}}})).await;

    let silent = grant(&s, "kode.team", &["events.subscribe"]).await;
    let refused = client.post(format!("{}/api/ext/v1/events/publish", s.url)).bearer_auth(&silent).json(&json!({"name":"mention","payload":{}})).send().await.unwrap();
    assert_eq!(refused.status(), 403);
    let team = grant(&s, "kode.team", &["events.publish"]).await;
    let publish_event = |payload: Value| client.post(format!("{}/api/ext/v1/events/publish", s.url)).bearer_auth(team.clone()).json(&json!({"name":"mention","payload":payload})).send();
    let other_room: Value = publish_event(json!({"room":"random","text":"hi"})).await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(other_room["topic"], "kode.team/mention");
    publish_event(json!({"room":"general","text":"@Kit can you check the build?"})).await.unwrap().error_for_status().unwrap();

    let view = until(&s, "the run to start", |v| v["runs"].as_array().unwrap().iter().any(|r| r["status"] == "running")).await;
    assert_eq!(view["runs"].as_array().unwrap().len(), 1, "the other room's mention does not match");
    let run = view["runs"][0].clone();
    let session = run["session_id"].as_u64().unwrap();
    {
        let recorded = recorded.lock();
        let payload = &recorded.creates[0];
        assert_eq!(payload["permission_mode"], "default", "the bot ceiling caps the watch");
        assert_eq!(payload["cwd"].as_str(), work.path().to_str(), "a run with no event workspace works in the bot's folder");
        assert!(payload["system_prompt"].as_str().unwrap().contains("You triage."));
    }
    for _ in 0..100 {
        if !recorded.lock().inputs.is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let task = recorded.lock().inputs[0].clone();
    assert!(task.contains("@Kit can you check the build?") && task.contains("Answer the mention."), "{task}");

    publish_as(
        &s.ctx,
        "gui:1:1",
        "claude",
        "idle",
        json!([
            {"key":"r1","kind":"session.status","payload":{"status":"busy"}},
            {"key":"r2","kind":"message","payload":{"id":"r2","role":"assistant","text":"Build is green; replied in #general."}},
            {"key":"r3","kind":"session.status","payload":{"status":"idle"}},
        ]),
    );
    let view = until(&s, "the run to finish", |v| v["runs"][0]["status"] == "completed").await;
    assert_eq!(view["runs"][0]["summary"], "Build is green; replied in #general.");
    assert_eq!(view["runs"][0]["session_id"], session);
    assert_eq!(view["unseen"][&kit_id], 1);
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    let view = until(&s, "settled runs", |_| true).await;
    assert_eq!(view["runs"].as_array().unwrap().len(), 1, "a run's own turn never triggers a watch");

    // The same kind of event again continues the watch's session.
    publish_event(json!({"room":"general","text":"@Kit is the deploy done?"})).await.unwrap().error_for_status().unwrap();
    let view = until(&s, "the second run to start", |v| v["runs"].as_array().unwrap().len() == 2 && v["runs"][0]["status"] == "running").await;
    assert_eq!(view["runs"][0]["session_id"], session, "the second run reuses the first run's session");
    assert_eq!(recorded.lock().creates.len(), 1, "no new session for the same watch");
    let task = recorded.lock().inputs.iter().find(|t| t.contains("@Kit is the deploy done?")).cloned().unwrap_or_default();
    assert!(task.contains("Answer the mention.") && !task.contains("上一次运行的结论"), "{task}");
    publish_as(
        &s.ctx,
        "gui:1:1",
        "claude",
        "idle",
        json!([
            {"key":"r4","kind":"session.status","payload":{"status":"busy"}},
            {"key":"r5","kind":"message","payload":{"id":"r5","role":"assistant","text":"Deploy finished."}},
            {"key":"r6","kind":"session.status","payload":{"status":"idle"}},
        ]),
    );
    let view = until(&s, "the second run to finish", |v| v["runs"][0]["status"] == "completed").await;
    assert_eq!(view["runs"][0]["summary"], "Deploy finished.");
    assert_eq!(view["runs"][1]["summary"], "Build is green; replied in #general.", "the earlier run keeps its own result");

    let seen = watches(&s, json!({"action":"seen","bot":kit_id})).await;
    assert!(seen["unseen"].get(&kit_id).is_none());
}

#[tokio::test]
async fn a_bot_with_a_main_conversation_takes_every_run_there() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let client = reqwest::Client::new();
    let work = tempfile::tempdir().unwrap();
    let kit = legacy_bot(&s, json!({"name":"Kit","persona":"You triage.","backend_key":"claude","permission_ceiling":"default"}), work.path()).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    publish_as(&s.ctx, "gui:main", "claude", "idle", json!([]));
    bots(&s, json!({"action":"set_main_session","id":kit_id,"session":{"runtime":"gui","session_id":"gui:main"}})).await;
    let main = s.ctx.runtimes.find("gui", "gui:main").unwrap();
    watches(&s, json!({"action":"upsert","bot":kit_id,"spec":{"name":"Mentions","on":{"topic":"kode.team/mention"},"do":"Answer the mention.","policy":{"coalesce_secs":0}}})).await;
    watches(&s, json!({"action":"upsert","bot":kit_id,"spec":{"name":"Alerts","on":{"topic":"kode.team/alert"},"do":"Look at the alert.","policy":{"coalesce_secs":0}}})).await;
    watches(&s, json!({"action":"upsert","bot":kit_id,"spec":{"name":"Turns","on":{"topic":"session.turn_completed"},"do":"Summarize.","policy":{"coalesce_secs":0}}})).await;
    let team = grant(&s, "kode.team", &["events.publish"]).await;
    let publish_event = |name: &str, payload: Value| client.post(format!("{}/api/ext/v1/events/publish", s.url)).bearer_auth(team.clone()).json(&json!({"name":name,"payload":payload})).send();
    let finish = |key: &str, text: &str| {
        publish_as(
            &s.ctx,
            "gui:main",
            "claude",
            "idle",
            json!([
                {"key":format!("{key}a"),"kind":"session.status","payload":{"status":"busy"}},
                {"key":format!("{key}b"),"kind":"message","payload":{"id":format!("{key}b"),"role":"assistant","text":text}},
                {"key":format!("{key}c"),"kind":"session.status","payload":{"status":"idle"}},
            ]),
        );
    };

    publish_event("mention", json!({"text":"@Kit can you check the build?"})).await.unwrap().error_for_status().unwrap();
    let view = until(&s, "the run to start", |v| v["runs"].as_array().unwrap().iter().any(|r| r["status"] == "running")).await;
    assert_eq!(view["runs"][0]["session_id"], main, "the run goes into the main conversation");
    let task = inputs_containing(&recorded, "@Kit can you check the build?").await;
    assert!(task.contains("Answer the mention."), "{task}");
    // Another watch waits for the main conversation instead of opening a session.
    publish_event("alert", json!({"text":"disk almost full"})).await.unwrap().error_for_status().unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    assert_eq!(until(&s, "runs", |_| true).await["runs"].as_array().unwrap().len(), 1);

    finish("m1", "Build is green.");
    let view = until(&s, "the alert run to start", |v| v["runs"].as_array().unwrap().len() == 2 && v["runs"][0]["status"] == "running").await;
    assert_eq!(view["runs"][1]["summary"], "Build is green.");
    assert_eq!(view["runs"][0]["session_id"], main);
    inputs_containing(&recorded, "disk almost full").await;
    finish("m2", "Cleaned the cache.");
    let view = until(&s, "the alert run to finish", |v| v["runs"][0]["status"] == "completed").await;
    assert_eq!(view["runs"][0]["summary"], "Cleaned the cache.");
    tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
    let view = until(&s, "settled runs", |_| true).await;
    assert_eq!(view["runs"].as_array().unwrap().len(), 2, "the main conversation's turns never wake its own bot");
    assert!(recorded.lock().creates.is_empty(), "no new session while the main conversation is open");
    assert!(!recorded.lock().inputs.iter().any(|t| t.contains("你在独立会话里完成了")), "a run in main is not reported back into itself");
}

async fn messages_to(s: &Server, target: &str, what: &str, ok: impl Fn(&crate::messaging::model::Message) -> bool) -> crate::messaging::model::Message {
    for _ in 0..200 {
        if let Some(found) = s.hub.store.messages().unwrap().into_iter().find(|m| m.target.session_id == target && ok(m)) {
            return found;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("no message for {what}: {:?}", s.hub.store.messages().unwrap());
}

#[tokio::test]
async fn delegation_trigger_settings_are_owner_editable_and_live_in_session_catalog() {
    let s = server().await;
    let http = reqwest::Client::new();
    let root = format!("{}/api/v1/messaging", s.url);
    let session = s.hub.store.register(crate::messaging::model::RegisterRequest {
        session_id: "trigger-reader".into(), runtime: "external".into(),
        title: "Policy reader".into(), owner_token: None,
    }).unwrap();
    // A pre-upgrade document has no trigger override.
    s.hub.store.save_document("integrations", 0, json!({
        "messaging_enabled": true, "memory_enabled": false,
    })).unwrap();
    let status = || http.get(format!("{root}/integrations")).bearer_auth(ADMIN);
    let patch_body = |token: &str, body: Value| http.post(format!("{root}/integrations")).bearer_auth(token)
        .json(&body);
    let patch = |token: &str, prompt: &str| patch_body(token, json!({"delegation_trigger_prompt": prompt}));
    let catalog = || http.get(format!("{root}/session-tools/catalog")).bearer_auth(&session.owner_token);
    let defaults: Value = status().send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let default = defaults["default_delegation_trigger_prompt"].as_str().unwrap();
    assert!(default.contains("分析这个 Bug"));
    assert_eq!(defaults["delegation_trigger_prompt"], "");
    assert_eq!(defaults["delegation_auto_scope"], "partners");
    assert_eq!(patch(&session.owner_token, "not an owner").send().await.unwrap().status(), reqwest::StatusCode::FORBIDDEN);
    assert_eq!(patch_body(&session.owner_token, json!({"delegation_auto_scope": "all"})).send().await.unwrap().status(), reqwest::StatusCode::FORBIDDEN);
    for invalid in ["bad\0prompt".to_owned(), "规".repeat(2001)] {
        assert!(patch(ADMIN, &invalid).send().await.unwrap().status().is_client_error());
    }
    assert!(patch_body(ADMIN, json!({"delegation_auto_scope": "invalid"})).send().await.unwrap().status().is_client_error());
    // Default scope ("partners") suppresses automatic trigger rules on plain sessions while keeping manual delegation available.
    let plain_default: Value = catalog().send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(plain_default["delegationEnabled"], true);
    assert_eq!(plain_default["delegationAutoScope"], "partners");
    assert_eq!(plain_default["delegationAutoTrigger"], false);
    assert!(plain_default.get("delegationTrigger").is_none());
    // Switching scope to "all" activates automatic trigger rules on plain sessions without adding unknown fields to "integrations".
    let scoped: Value = patch_body(ADMIN, json!({"delegation_auto_scope": "all"})).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(scoped["delegation_auto_scope"], "all");
    let raw_integrations = s.hub.store.document("integrations").unwrap()["value"].clone();
    assert!(raw_integrations.get("delegation_auto_scope").is_none(), "rollback safety: integrations doc must stay deny_unknown_fields-compatible");
    let empty: Value = catalog().send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(empty["delegationRoles"], json!([]));
    assert_eq!(empty["delegationAutoTrigger"], false);
    assert!(empty.get("delegationTrigger").is_none());
    s.hub.store.save_document("delegation-roles", 0, json!({"version":1,"roles":[{
        "id":"review","name":"Review","description":"Review changes","profileId":"builtin-claude","enabled":true
    }]})).unwrap();
    let initial: Value = catalog().send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(initial["delegationAutoScope"], "all");
    assert_eq!(initial["delegationAutoTrigger"], true);
    assert_eq!(initial["delegationTrigger"]["prompt"], default);
    let custom = "先委派功能验证。\n简单追问直接回答。";
    let updated: Value = patch(ADMIN, &format!("  {custom} ")).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(updated["delegation_trigger_prompt"], custom);
    assert_eq!(updated["delegation_auto_scope"], "all");
    assert_eq!(updated["memory_enabled"], false);
    let fresh: Value = catalog().send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(fresh["delegationTrigger"]["prompt"], custom);
    patch(ADMIN, "").send().await.unwrap().error_for_status().unwrap();
    let restored: Value = catalog().send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(restored["delegationTrigger"]["prompt"], default);
    // Switching to "explicit" disables automatic trigger rules on plain sessions too.
    let explicit: Value = patch_body(ADMIN, json!({"delegation_auto_scope": "explicit"})).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(explicit["delegation_auto_scope"], "explicit");
    let plain_explicit: Value = catalog().send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(plain_explicit["delegationEnabled"], true);
    assert_eq!(plain_explicit["delegationAutoScope"], "explicit");
    assert_eq!(plain_explicit["delegationAutoTrigger"], false);
    assert!(plain_explicit.get("delegationTrigger").is_none());
}

#[tokio::test]
async fn session_index_round_trips_monitor_interface_options() {
    let s = server().await;
    let http = reqwest::Client::new();
    let url = format!("{}/api/v1/messaging/workbench/documents/session-index", s.url);
    let interface = json!({
        "tokenIsland":true, "tokenPeriod":"today", "tokenMetric":"tokens_cost", "quotaMode":"custom",
        "autoIncludeNew":false, "excluded":["codex"], "included":["cursor"]
    });
    let value = json!({"version":1, "presentation":{"interface":interface}});
    let revision = s.hub.store.document("session-index").unwrap()["revision"].clone();
    http.post(&url).bearer_auth(ADMIN).json(&json!({"expected_revision":revision,"value":value}))
        .send().await.unwrap().error_for_status().unwrap();
    let saved: Value = http.get(&url).bearer_auth(ADMIN).send().await.unwrap()
        .error_for_status().unwrap().json().await.unwrap();
    assert_eq!(saved["value"]["presentation"]["interface"], interface);
}

#[tokio::test]
async fn session_tools_preserve_cursor_role_options_in_dsh_and_omit_them_in_tui() {
    let s = server().await;
    let register = |id: &str| s.hub.store.register(crate::messaging::model::RegisterRequest {
        session_id: id.into(), runtime: "dsh".into(), title: id.into(), owner_token: None,
    }).unwrap();
    let caller = register("cursor-caller");
    register("cursor-child");
    let work = tempfile::tempdir().unwrap();
    let role = json!({"id":"review","name":"Review","description":"Check","enabled":true,
        "profileId":"builtin-cursor","model":"grok","fast":false,"modelConfig":{"context":"256k"}});
    s.hub.store.save_document("delegation-roles", 0, json!({"version":1,"roles":[role]})).unwrap();
    let http = reqwest::Client::new();
    let create = |runtime: &str| http.post(format!("{}/api/v1/messaging/session-tools/call", s.url))
        .bearer_auth(&caller.owner_token)
        .json(&json!({"name":"kode_sessions_create","arguments":{"title":"Review-Change","task":"Check",
            "runtime":runtime,"role_id":"review","cwd":work.path(),"idempotency_key":format!("cursor-review-{runtime}")}}))
        .send();
    let mut agents = s.hub.store.document("agents").unwrap();
    agents["value"]["desktop_backends"]["cursor"] =
        json!({"command":"test-cli","protocol":"cursor","enabled":true});
    s.hub.store.save_document("agents", agents["revision"].as_u64().unwrap(), agents["value"].clone()).unwrap();
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _gui = host(s.ctx.clone(), recorded.clone());
    for _ in 0..100 {
        if s.ctx.runtimes.available("gui") { break; }
        tokio::task::yield_now().await;
    }
    let tui: Value = create("tui").await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(tui["runtime"], "tui");
    let gui_create = recorded.lock().creates[0].clone();
    assert_eq!(gui_create["backend_key"], "cursor");
    assert_eq!(gui_create["model"], "grok");
    assert!(gui_create.get("fast").is_none());
    assert!(gui_create.get("model_config").is_none());
    let runtime = &s.ctx.runtimes;
    runtime.publish(&s.ctx, serde_json::from_value(json!({
        "runtime":"dsh","boot_id":"dsh-test","sessions":[]
    })).unwrap()).unwrap();
    let run_host = async {
        for kind in ["backends", "create_session"] {
            let batch = runtime.claim_wait("dsh", "dsh-test", std::time::Duration::from_secs(5)).await.unwrap();
            let command = &batch["commands"][0];
            assert_eq!(command["kind"], kind);
            let mut value = json!({"capabilities":{"delegationSelection":true}});
            if kind == "create_session" {
                let payload = &command["payload"];
                assert_eq!(payload["backend_key"], "dsh:builtin-cursor");
                assert_eq!(payload["fast"], false);
                assert_eq!(payload["model_config"], role["modelConfig"]);
                let digest = super::store::digest("cursor-caller\ncursor-review-dsh");
                let state = s.hub.ext.store.state(&format!("session_create:{}", &digest[..48])).unwrap().unwrap();
                assert_eq!(state["route"], role);
                assert!(state["route_fingerprint"].is_string());
                assert_ne!(state["route_fingerprint"], state["fingerprint"]);
                value = json!({"id":42,"runtime_session_id":"cursor-child","model":"grok"});
            }
            runtime.settle("dsh", "dsh-test", command["id"].as_str().unwrap(), json!({"value":value})).unwrap();
        }
    };
    let (response, ()) = tokio::join!(create("dsh"), run_host);
    let result: Value = response.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(result["fast"], false);
    assert_eq!(result["model_config"], role["modelConfig"]);
    s.hub.store.save_document("delegation-roles", 1, json!({"version":1,"roles":[]})).unwrap();
    let retry: Value = create("dsh").await.unwrap().error_for_status().unwrap().json().await.unwrap();
    if retry["status"] == "starting" {
        assert_eq!(retry["target"], result["target"]);
    } else {
        assert!(retry.get("status").is_none(), "{retry}");
        assert_eq!(retry["target"]["session_id"], "cursor-child");
        assert_eq!(retry["runtime_session_id"], 42);
    }
    assert_eq!(retry["fast"], false);
    assert_eq!(retry["model_config"], role["modelConfig"]);
    let digest = super::store::digest("cursor-caller\ncursor-review-dsh");
    let state = s.hub.ext.store.state(&format!("session_create:{}", &digest[..48])).unwrap().unwrap();
    assert_eq!(state["route"], role);
    assert!(state["route_fingerprint"].is_string());
}

#[tokio::test]
async fn delegation_role_catalog_and_creation_follow_an_exact_profile_and_survive_edits() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let http = reqwest::Client::new();
    let work = tempfile::tempdir().unwrap();
    let root = format!("{}/api/v1/messaging", s.url);
    let p = s.hub.store.register(crate::messaging::model::RegisterRequest {
        session_id: "role-caller".into(), runtime: "dsh".into(),
        title: "Caller".into(), owner_token: None,
    }).unwrap();
    let mut state = s.hub.store.document("agents").unwrap();
    let conf = json!({"command":"test-cli","protocol":"codex","enabled":true,"args":[],"model_flag":"--model"});
    let profile = json!({"id":"review-agent","type":"codex","name":"Reviewer","origin":"custom","env":{"PRIVATE":"never-publish"}});
    state["value"]["profiles"].as_array_mut().unwrap().push(profile);
    state["value"]["desktop_ids"]["review-agent"] = json!("custom-review");
    state["value"]["desktop_backends"]["custom-review"] = conf;
    s.hub.store.save_document("agents", state["revision"].as_u64().unwrap(), state["value"].clone()).unwrap();

    let on = json!({"id":"review","name":"评审","description":"检查提交","profileId":"review-agent","model":"test-model","reasoningEffort":"high","enabled":true,"readOnly":true,"permissionCeiling":"acceptEdits","maxDepth":1,"maxChildren":1});
    let off = json!({"id":"off","enabled":false,"name":"off","description":"paused","profileId":"review-agent"});
    let removed = json!({"id":"removed","enabled":true,"name":"old","description":"deleted agent","profileId":"no-longer-exists"});
    let document = format!("{root}/workbench/documents/delegation-roles");
    let save = |rev, roles| http.post(&document).bearer_auth(ADMIN).json(&json!({
        "expected_revision":rev, "value":{"version":1,"roles":roles},
    }));
    assert!(save(0, json!([on,on])).send().await.unwrap().status().is_client_error());
    save(0, json!([on,off,removed])).send().await.unwrap().error_for_status().unwrap();
    assert!(save(0, json!([])).send().await.unwrap().status().is_client_error());
    assert!(http.get(&document).bearer_auth(&p.owner_token).send().await.unwrap().status().is_client_error());
    let directory: Value = http.get(format!("{root}/session-tools/catalog")).bearer_auth(&p.owner_token)
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let published = directory["delegationRoles"].as_array().unwrap();
    assert_eq!(published.len(), 1);
    assert_eq!(published[0]["agent"], "Reviewer");
    assert_eq!(published[0]["reasoningEffort"], "high");
    assert_eq!(published[0]["readOnly"], true);
    assert_eq!(published[0]["maxChildren"], 1);
    assert!(!directory.to_string().contains("never-publish"));
    let args = json!({"title":"Review-Change","task":"Inspect changes","runtime":"tui","cwd":work.path(),
        "idempotency_key":"one-review","role_id":"review"});
    let create = |args: &Value| http.post(format!("{root}/session-tools/call")).bearer_auth(&p.owner_token)
        .json(&json!({"name":"kode_sessions_create","arguments":args}));
    let mut conflict = args.clone();
    conflict["agent"] = json!("other");
    assert!(create(&conflict).send().await.unwrap().status().is_client_error());
    let mut escalation = args.clone();
    escalation["permission_mode"] = json!("acceptEdits");
    assert_eq!(create(&escalation).send().await.unwrap().status(), reqwest::StatusCode::FORBIDDEN);
    let result: Value = create(&args).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(result["profile_id"], "review-agent");
    assert_eq!(result["reasoning_effort"], "high");
    assert_eq!(result["role_id"], "review");
    let first = recorded.lock().creates[0].clone();
    assert_eq!(first["backend_key"], "custom-review");
    assert_eq!(first["model"], "test-model");
    assert_eq!(first["reasoning_effort"], "high");
    assert_eq!(first["strict_selection"], true);
    assert_eq!(first["permission_mode"], "plan");
    assert_eq!(result["roleReadOnly"], true);
    let child = result["target"]["session_id"].as_str().unwrap();
    assert_eq!(s.hub.ext.store.state(&format!("role_session:{child}")).unwrap().unwrap()["permissionCeiling"], "plan");
    let mut second = args.clone();
    second["idempotency_key"] = json!("second-review");
    assert_eq!(create(&second).send().await.unwrap().status(), reqwest::StatusCode::TOO_MANY_REQUESTS);
    let depth_response = http.post(format!("{root}/session-tools/call")).bearer_auth(ADMIN)
        .json(&json!({"caller_session":child, "name":"kode_sessions_create","arguments":second}))
        .send().await.unwrap();
    assert_eq!(depth_response.status(), reqwest::StatusCode::FORBIDDEN);
    assert!(depth_response.text().await.unwrap().contains("maxDepth"));
    save(1, json!([])).send().await.unwrap().error_for_status().unwrap();
    let retry: Value = create(&args).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(result, retry);
    assert_eq!(recorded.lock().creates.len(), 1);
    let mut new_job = args;
    new_job["idempotency_key"] = json!("after-edit");
    assert!(create(&new_job).send().await.unwrap().status().is_client_error());
}

#[tokio::test]
async fn an_unclaimed_run_message_does_not_hold_the_bots_other_watches() {
    let s = server().await;
    let _host = host(s.ctx.clone(), Arc::new(Mutex::new(Recorded::default())));
    let http = reqwest::Client::new();
    let work = tempfile::tempdir().unwrap();
    let kit = legacy_bot(&s, json!({"name":"Kit","backend_key":"claude","permission_ceiling":"default"}), work.path()).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    let published: Value = http.post(format!("{}/api/v1/messaging/runtime/publish", s.url)).bearer_auth(ADMIN)
        .json(&json!({"runtime":"gui","boot_id":BOOT,"sessions":[{"session_id":"gui:main","dto":{"title":"Kit","backend_key":"claude","status":"idle","cwd":work.path()},"events":[]}]}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let main = published["sessions"][0]["id"].as_u64().unwrap();
    bots(&s, json!({"action":"set_main_session","id":kit_id,"session":{"runtime":"gui","session_id":"gui:main"}})).await;
    watches(&s, json!({"action":"upsert","bot":kit_id,"spec":{"name":"Mentions","on":{"topic":"kode.team/mention"},"do":"Answer the mention.","policy":{"coalesce_secs":0}}})).await;
    watches(&s, json!({"action":"upsert","bot":kit_id,"spec":{"name":"Alerts","on":{"topic":"kode.team/alert"},"do":"Look at the alert.","policy":{"coalesce_secs":0}}})).await;

    // A busy (or stale) main conversation never claims the run's message.
    publish_as(&s.ctx, "gui:main", "claude", "busy", json!([]));
    let team = grant(&s, "kode.team", &["events.publish"]).await;
    let publish_event = |name: &str, payload: Value| http.post(format!("{}/api/ext/v1/events/publish", s.url)).bearer_auth(&team).json(&json!({"name":name,"payload":payload})).send();
    publish_event("mention", json!({"text":"@Kit check the build"})).await.unwrap().error_for_status().unwrap();
    let view = until(&s, "the run to start", |v| v["runs"].as_array().unwrap().iter().any(|r| r["status"] == "running")).await;
    assert_eq!(view["runs"].as_array().unwrap().len(), 1);
    assert_eq!(view["runs"][0]["session_id"], main);
    let stuck = messages_to(&s, &format!("kode:runtime:gui:{main}"), "the unclaimed run", |m| m.content.contains("@Kit check the build")).await;
    assert_eq!(stuck.status, kode_protocol::Status::Received);

    // Once the delivery patience passes, the open run is retired and a batch
    // waiting for another watch reaches the main conversation.
    tokio::time::sleep(std::time::Duration::from_millis(1_300)).await;
    publish_event("alert", json!({"text":"disk almost full"})).await.unwrap().error_for_status().unwrap();
    let view = until(&s, "the unclaimed run to retire and the alert run to start", |v| {
        let runs = v["runs"].as_array().unwrap();
        runs.len() == 2 && runs[0]["status"] == "running" && runs[1]["status"] == "failed"
    }).await;
    assert!(view["runs"][1]["error"].as_str().unwrap().contains("没有被主对话接收"));
    let alerts = view["watches"].as_array().unwrap().iter()
        .find(|watch| watch["spec"]["name"] == "Alerts").unwrap()["id"].as_str().unwrap().to_owned();
    assert_eq!(view["runs"][0]["watch_id"], alerts);
    assert_eq!(view["runs"][0]["session_id"], main);
}

#[tokio::test]
async fn an_exited_main_conversation_does_not_swallow_a_watch_run() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let kit = bots(&s, json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude","permission_ceiling":"default"}})).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    publish_as(&s.ctx, "gui:main", "claude", "idle", json!([]));
    let main = s.ctx.runtimes.find("gui", "gui:main").unwrap();
    bots(&s, json!({"action":"set_main_session","id":kit_id,"session":{"runtime":"gui","session_id":"gui:main"}})).await;
    watches(&s, json!({"action":"upsert","bot":kit_id,"spec":{"name":"Mentions","on":{"topic":"kode.team/mention"},"do":"Answer the mention.","policy":{"coalesce_secs":0}}})).await;
    // runtimes.find still knows an exited session; no runtime will claim a
    // message addressed to it, so the run must go to its own session.
    publish_as(&s.ctx, "gui:main", "claude", "exited", json!([]));
    let team = grant(&s, "kode.team", &["events.publish"]).await;
    reqwest::Client::new().post(format!("{}/api/ext/v1/events/publish", s.url)).bearer_auth(&team)
        .json(&json!({"name":"mention","payload":{"text":"@Kit check the build"}}))
        .send().await.unwrap().error_for_status().unwrap();
    let view = until(&s, "the run to start", |v| v["runs"].as_array().unwrap().iter().any(|r| r["status"] == "running")).await;
    assert_ne!(view["runs"][0]["session_id"], main);
    assert!(s.hub.store.messages().unwrap().iter().all(|m| m.target.session_id != format!("kode:runtime:gui:{main}")));
    assert!(inputs_containing(&recorded, "@Kit check the build").await.contains("Answer the mention."));
}

#[tokio::test]
async fn watches_and_helpers_reach_the_bot_over_session_messaging() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let http = reqwest::Client::new();
    let work = tempfile::tempdir().unwrap();
    let kit = legacy_bot(&s, json!({"name":"Kit","backend_key":"claude","permission_ceiling":"default","delegation":{"capabilities":{"targetScope":"Any"}}}), work.path()).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    // Published through the runtime API, the main conversation is a messaging principal.
    let published: Value = http.post(format!("{}/api/v1/messaging/runtime/publish", s.url)).bearer_auth(ADMIN)
        .json(&json!({"runtime":"gui","boot_id":BOOT,"sessions":[{"session_id":"gui:main","dto":{"title":"Kit","backend_key":"claude","status":"idle","cwd":work.path()},"events":[]}]}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let main = published["sessions"][0]["id"].as_u64().unwrap();
    let main_principal = format!("kode:runtime:gui:{main}");
    bots(&s, json!({"action":"set_main_session","id":kit_id,"session":{"runtime":"gui","session_id":"gui:main"}})).await;

    // A watch run arrives as a message from the watch.
    watches(&s, json!({"action":"upsert","bot":kit_id,"spec":{"name":"Mentions","on":{"topic":"kode.team/mention"},"do":"Answer the mention.","policy":{"coalesce_secs":0}}})).await;
    let team = grant(&s, "kode.team", &["events.publish"]).await;
    http.post(format!("{}/api/ext/v1/events/publish", s.url)).bearer_auth(&team).json(&json!({"name":"mention","payload":{"text":"@Kit check the build"}})).send().await.unwrap().error_for_status().unwrap();
    let run_message = messages_to(&s, &main_principal, "the watch run", |m| m.content.contains("@Kit check the build")).await;
    assert!(run_message.source.session_id.starts_with("kode:notice:watch:"), "{run_message:?}");
    assert_eq!(run_message.title.as_deref(), Some("关注 · Mentions"));
    assert!(!run_message.interrupt, "a run waits for the conversation's current turn");
    let view = until(&s, "the run to start", |v| v["runs"].as_array().unwrap().iter().any(|r| r["status"] == "running")).await;
    assert_eq!(view["runs"][0]["session_id"], main);
    let typed = inputs_containing(&recorded, "@Kit check the build").await;
    assert!(typed.starts_with(&format!("[Session message {}", run_message.id)), "{typed}");
    let finish = |native: &str, key: &str, text: &str| {
        publish_as(&s.ctx, native, "claude", "idle", json!([
            {"key":format!("{key}a"),"kind":"session.status","payload":{"status":"busy"}},
            {"key":format!("{key}b"),"kind":"message","payload":{"id":format!("{key}b"),"role":"assistant","text":text}},
            {"key":format!("{key}c"),"kind":"session.status","payload":{"status":"idle"}},
        ]));
    };
    finish("gui:main", "m1", "Build is green.");
    let view = until(&s, "the run to finish", |v| v["runs"][0]["status"] == "completed").await;
    assert_eq!(view["runs"][0]["summary"], "Build is green.");
    assert!(recorded.lock().creates.is_empty());

    // A helper the bot dispatched answers its assignment when its turn ends.
    let credential: Value = http.post(format!("{}/api/v1/messaging/native/{main}/credential", s.url)).bearer_auth(ADMIN).send().await.unwrap().json().await.unwrap();
    let spawned: Value = http.post(format!("{}/api/v1/messaging/session-tools/call", s.url)).bearer_auth(credential["token"].as_str().unwrap())
        .json(&json!({"name":"kode_sessions_create","arguments":{"title":"调研-构建","task":"Find why CI is slow","idempotency_key":"helper-1","cwd":work.path(),"runtime":"tui","model":"fixture-model"}}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let helper = spawned["target"]["session_id"].as_str().unwrap().to_owned();
    let assignment = spawned["message_id"].as_str().unwrap().to_owned();
    // The helper is remembered as a child of the conversation that created it,
    // and every session list projects that link onto the child's DTO.
    let helper_id: u64 = helper.rsplit(':').next().unwrap().parse().unwrap();
    let runtime = s.ctx.runtimes.snapshot(helper_id).unwrap();
    let canonical = runtime["runtime_session_id"].as_str().unwrap();
    let tree = s.hub.store.document(crate::messaging::session_tree::DOCUMENT).unwrap();
    let edge = &tree["value"]["links"][canonical];
    assert_eq!(edge["parent"], main_principal.as_str(), "{tree}");
    assert_eq!(edge["kind"], "helper");
    assert_eq!(edge["title"], "Audit-构建");
    assert_eq!(edge["agent"], "claude");
    assert_eq!(edge["model"], "fixture-model");
    assert_eq!(edge["child_id"], helper_id);
    assert!(edge["child_node_id"].is_null());
    assert_eq!(super::super::bots::roster(&s.hub).unwrap().1.adopted[canonical], kit_id);
    let mut snapshots = s.ctx.runtimes.snapshots();
    crate::messaging::project_ctx_sessions(&s.ctx, &mut snapshots);
    let child = snapshots.iter().find(|row| row["local_id"] == helper_id).expect("helper session listed");
    assert_eq!(child["dto"]["parent_session_id"], main, "{child}");
    assert_eq!(child["dto"]["child_kind"], "helper");
    let parent = snapshots.iter().find(|row| row["local_id"] == main).unwrap();
    assert!(parent["dto"]["parent_session_id"].is_null());
    finish("gui:1:1", "h1", "CI waits on a cold cache.");
    let reply = messages_to(&s, &main_principal, "the helper's conclusion", |m| m.source.session_id == helper).await;
    assert_eq!(reply.in_reply_to.as_deref(), Some(assignment.as_str()), "the conclusion replies to the assignment");
    assert_eq!(reply.content, "CI waits on a cold cache.");
    assert_eq!(reply.title.as_deref(), Some("回复：Audit-构建"));
    inputs_containing(&recorded, "CI waits on a cold cache.").await;

    // A helper that replied by itself is not echoed.
    s.hub.send(&helper, crate::messaging::model::SendRequest {
        relation: None,
        source: Some(helper.clone()),
        target: crate::messaging::model::Address { node_id: s.hub.node_id().into(), session_id: main_principal.clone() },
        content: "Warmed the cache; CI takes 4 minutes now.".into(),
        title: Some("回复：调研-构建".into()),
        idempotency_key: "helper-own-reply".into(),
        in_reply_to: Some(assignment.clone()),
        interrupt: false,
        ttl_seconds: 600,
    }).unwrap();
    finish("gui:1:1", "h2", "Warmed the cache; CI takes 4 minutes now.");
    tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
    let from_helper = s.hub.store.messages().unwrap().into_iter().filter(|m| m.source.session_id == helper && m.target.session_id == main_principal).count();
    assert_eq!(from_helper, 2, "one automatic conclusion and the helper's own reply");
}

/// A bot's main conversation, published through the runtime API like a
/// restarted Host would, that helpers can be dispatched from.
struct Lead {
    work: tempfile::TempDir,
    credential: String,
    principal: String,
}

async fn lead(s: &Server) -> Lead {
    let http = reqwest::Client::new();
    let work = tempfile::tempdir().unwrap();
    let kit = legacy_bot(&s, json!({"name":"Kit","backend_key":"claude","permission_ceiling":"default","delegation":{"capabilities":{"targetScope":"Any"}}}), work.path()).await;
    let published: Value = http.post(format!("{}/api/v1/messaging/runtime/publish", s.url)).bearer_auth(ADMIN)
        .json(&json!({"runtime":"gui","boot_id":BOOT,"sessions":[{"session_id":"gui:main","dto":{"title":"Kit","backend_key":"claude","status":"idle","cwd":work.path()},"events":[]}]}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let main = published["sessions"][0]["id"].as_u64().unwrap();
    bots(&s, json!({"action":"set_main_session","id":kit["saved_id"],"session":{"runtime":"gui","session_id":"gui:main"}})).await;
    let credential: Value = http.post(format!("{}/api/v1/messaging/native/{main}/credential", s.url)).bearer_auth(ADMIN).send().await.unwrap().json().await.unwrap();
    Lead { work, credential: credential["token"].as_str().unwrap().to_owned(), principal: format!("kode:runtime:gui:{main}") }
}

/// A helper the lead dispatched with `kode_sessions_create`.
struct Helper {
    key: String,
    id: u64,
    native: String,
    assignment: String,
}

async fn dispatch(s: &Server, lead: &Lead, key: &str) -> Helper {
    let response = reqwest::Client::new().post(format!("{}/api/v1/messaging/session-tools/call", s.url)).bearer_auth(&lead.credential)
        .json(&json!({"name":"kode_sessions_create","arguments":{"title":"调研-构建","task":"Find why CI is slow","idempotency_key":key,"cwd":lead.work.path(),"runtime":"tui","model":"fixture-model"}}))
        .send().await.unwrap();
    let status = response.status();
    let body = response.text().await.unwrap();
    assert!(status.is_success(), "dispatch {key}: {body}");
    let spawned: Value = serde_json::from_str(&body).unwrap();
    let key = spawned["target"]["session_id"].as_str().unwrap().to_owned();
    let id = key.rsplit(':').next().unwrap().parse().unwrap();
    let native = s.ctx.runtimes.snapshot(id).unwrap()["runtime_session_id"].as_str().unwrap().to_owned();
    Helper { key, id, native, assignment: spawned["message_id"].as_str().unwrap().to_owned() }
}

/// A helper's turn: busy, an assistant line when `text` is some, then idle.
fn turn(key: &str, text: Option<&str>) -> Vec<Value> {
    let mut events = vec![json!({"key":format!("{key}a"),"kind":"session.status","payload":{"status":"busy"}})];
    if let Some(text) = text {
        events.push(json!({"key":format!("{key}b"),"kind":"message","payload":{"id":format!("{key}b"),"role":"assistant","text":text}}));
    }
    events.push(json!({"key":format!("{key}c"),"kind":"session.status","payload":{"status":"idle"}}));
    events
}

async fn wait_lifecycle(s: &Server, id: u64, kind: &str) {
    for _ in 0..200 {
        if s.hub.ext.store.last_lifecycle_event(id).unwrap().is_some_and(|event| event.kind == kind) {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("no {kind} for session {id}");
}

fn reports(s: &Server, helper: &Helper) -> Vec<crate::messaging::model::Message> {
    s.hub.store.messages().unwrap().into_iter().filter(|m| m.source.session_id == helper.key).collect()
}

#[tokio::test]
async fn dsh_replay_backfill_stays_behind_the_projector_checkpoint() {
    let s = unstarted_server().await;
    let publish = |events, replay: bool| {
        let mut dto = json!({"status":"idle"});
        if replay {
            dto["dsh_history_replay"] = json!({
                "id":uuid::Uuid::new_v4().to_string(), "start":true, "finish":true,
            });
        }
        let publication = serde_json::from_value(json!({
            "runtime":"dsh","boot_id":BOOT,"sessions":[{"session_id":"child","dto":dto,"events":events}],
        })).unwrap();
        s.ctx.runtimes.publish(&s.ctx, publication).unwrap();
    };
    let busy = json!({"key":"log:2","kind":"session.status","payload":{"status":"busy"}});
    let idle = json!({"key":"log:3","kind":"session.status","payload":{"status":"idle"}});
    // Only the later turn survives retention.
    publish(vec![busy.clone(), idle.clone()], false);
    let mut cursor = s.ctx.runtimes.events_after(0, 10).unwrap().last().unwrap().ts;
    let checkpoint = cursor;
    publish(vec![
        json!({"key":"log:0","kind":"session.status","payload":{"status":"busy"}}),
        json!({"key":"log:1","kind":"session.status","payload":{"status":"idle"}}),
        busy, idle,
    ], true);
    let mut projector = super::projector::Projector::new(super::projector::COMPLETION_GRACE);
    let completed = super::project(&s.hub.ext, &s.ctx, &mut projector, &mut cursor).unwrap();
    assert_eq!(cursor, checkpoint);
    assert!(completed.is_empty());
    assert!(projector.due(std::time::Instant::now() + std::time::Duration::from_secs(2)).is_empty());
}

#[tokio::test]
async fn dsh_cold_replay_without_anchors_is_history_only() {
    let s = unstarted_server().await;
    let status = |seq, status| json!({"key":format!("log:{seq}"),"kind":"session.status","payload":{"status":status}});
    let message = |seq| json!({
        "key":format!("log:{seq}"),"kind":"message","payload":{"id":seq,"role":"assistant","text":"Conclusion"},
    });
    let events = vec![status(0, "busy"), message(1), status(2, "idle"), status(3, "busy"), message(4), status(5, "idle")];
    let activity = json!({"status":"idle","dsh_activity":{"last_active_at":100}});
    let original = publish_runtime(&s, "dsh", "historical-child", activity.clone(), json!(events)).await;
    let id = original["sessions"][0]["id"].as_u64().unwrap();

    // Use the same deletion shape as retention, leaving the runtime DTO and
    // the projector's independently persisted checkpoint intact.
    let db = rusqlite::Connection::open(s._root.path().join("messages.runtime.sqlite")).unwrap();
    db.execute("UPDATE runtime_events SET ts=100+cursor WHERE session_id=?1", [id]).unwrap();
    let mut cursor = s.ctx.runtimes.latest_event();
    let checkpoint = cursor;
    s.hub.ext.store.set_state("runtime_cursor", &json!(cursor)).unwrap();
    assert_eq!(db.execute("DELETE FROM runtime_events WHERE session_id=?1 AND ts<=?2", (id, checkpoint)).unwrap(), 6);
    assert_eq!(s.ctx.runtimes.latest_event(), 0);

    let mut live = s.ctx.bus.subscribe();
    let replay_id = uuid::Uuid::new_v4().to_string();
    let mut dto = activity.clone();
    dto["dsh_history_replay"] = json!({"id":replay_id,"start":true,"finish":false});
    publish_runtime(&s, "dsh", "historical-child", dto.clone(), json!(&events[..3])).await;
    dto["dsh_history_replay"] = json!({"id":replay_id,"start":false,"finish":true});
    publish_runtime(&s, "dsh", "historical-child", dto, json!(&events[3..])).await;
    let restored: Vec<u64> = db.prepare("SELECT history_ts FROM runtime_events WHERE session_id=?1 AND origin='backfill' ORDER BY cursor")
        .unwrap().query_map([id], |row| row.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap();
    assert_eq!(restored.len(), 6);
    assert!(restored.windows(2).all(|pair| pair[0] < pair[1]));
    assert_eq!(s.ctx.runtimes.latest_event(), 0);
    assert!(std::iter::from_fn(|| live.try_recv().ok()).all(|event| {
        !matches!(event.r#type.as_str(), "session.status" | "message")
    }));

    let mut projector = super::projector::Projector::new(std::time::Duration::ZERO);
    let sequence = s.hub.ext.store.latest_seq();
    assert!(super::project(&s.hub.ext, &s.ctx, &mut projector, &mut cursor).unwrap().is_empty());
    assert_eq!(cursor, checkpoint);
    assert_eq!(s.hub.ext.store.latest_seq(), sequence);
    assert!(s.ctx.runtimes.events_after(0, 20).unwrap().is_empty());

    let live_events = json!([status(6, "busy"), message(7), status(8, "idle")]);
    publish_runtime(&s, "dsh", "historical-child", activity, live_events.clone()).await;
    let completed = super::project(&s.hub.ext, &s.ctx, &mut projector, &mut cursor).unwrap();
    assert_eq!(completed, vec![(id, cursor)]);
    assert!(cursor > checkpoint);

    let first_live = json!({"status":"idle","dsh_history_replay":{
        "id":uuid::Uuid::new_v4().to_string(),"start":true,"finish":true,
    }});
    let fresh = publish_runtime(&s, "dsh", "new-child", first_live, live_events).await;
    let fresh_id = fresh["sessions"][0]["id"].as_u64().unwrap();
    let completed = super::project(&s.hub.ext, &s.ctx, &mut projector, &mut cursor).unwrap();
    assert_eq!(completed, vec![(fresh_id, cursor)]);
}

#[tokio::test]
async fn dsh_explicit_live_replay_without_anchors_reaches_the_projector() {
    let s = unstarted_server().await;
    let activity = json!({"status":"idle","dsh_activity":{"last_active_at":100}});
    let prior = publish_runtime(&s, "dsh", "active-child", activity.clone(), json!([])).await;
    let id = prior["sessions"][0]["id"].as_u64().unwrap();
    assert!(s.ctx.runtimes.events_after(0, 10).unwrap().is_empty());

    let mut live = activity;
    live["dsh_history_replay"] = json!({
        "id":uuid::Uuid::new_v4().to_string(),"start":true,"finish":true,"cold":false,
    });
    publish_runtime(&s, "dsh", "active-child", live, json!([
        {"key":"log:0","kind":"session.status","payload":{"status":"busy"}},
        {"key":"log:1","kind":"message","payload":{"id":"reply","role":"assistant","text":"Done"}},
        {"key":"log:2","kind":"session.status","payload":{"status":"idle"}},
    ])).await;

    let events = s.ctx.runtimes.events_after(0, 10).unwrap();
    assert_eq!(events.len(), 3);
    let mut projector = super::projector::Projector::new(std::time::Duration::ZERO);
    let mut cursor = 0;
    let completed = super::project(&s.hub.ext, &s.ctx, &mut projector, &mut cursor).unwrap();
    assert_eq!(cursor, events[2].ts);
    assert_eq!(completed, vec![(id, cursor)]);
}

#[tokio::test]
async fn helper_idle_reports_each_final_message_id_once() {
    let s = unstarted_server().await;
    let lead = lead(&s).await;
    let native = "dsh-replay-child";
    let published = publish_runtime(&s, "dsh", native, json!({"status":"idle"}), json!([])).await;
    let id = published["sessions"][0]["id"].as_u64().unwrap();
    let key = format!("kode:runtime:gui:{id}");
    s.hub.store.register(crate::messaging::model::RegisterRequest {
        session_id: key.clone(), runtime: "dsh".into(), title: "Replay child".into(), owner_token: None,
    }).unwrap();
    use crate::messaging::model::{Address, SendRequest};
    let assignment = s.hub.send_assignment(&lead.principal, SendRequest {
        relation: None,
        source: Some(lead.principal.clone()),
        target: Address { node_id: s.hub.node_id().into(), session_id: key.clone() },
        content: "Do work".into(),
        title: Some("Replay assignment".into()),
        idempotency_key: "replay-assignment".into(),
        in_reply_to: None,
        interrupt: false,
        ttl_seconds: 600,
    }).unwrap().id;
    super::relay::remember_helper(&s.hub, &key, &lead.principal, &assignment, "Replay child", Some(id));
    let helper = Helper { key, id, native: native.into(), assignment };
    let state_key = format!("helper:{}", helper.key);
    assert!(s.hub.ext.store.state(&state_key).unwrap().unwrap()["handled_final_messages"].is_null());
    let start = crate::now_ms();
    let complete = |offset: u64, id: &str| {
        super::relay::observe_helper(&s.hub, helper.id, "session.turn_completed", &json!({
            "outcome": "idle",
            "turn_id": format!("{}:{}", helper.id, start + offset),
            "final_message": {"id":id,"text":"Same conclusion"},
        }));
    };

    own_report(&s, &helper.key, &lead.principal, "first-turn-report", "状态：完成");
    complete(0, "reported");
    complete(60_000, "reported");
    assert_eq!(reports(&s, &helper).len(), 1);

    complete(60_001, "relayed");
    complete(60_002, "relayed");
    assert_eq!(reports(&s, &helper).len(), 2);

    complete(60_003, "new");
    complete(60_004, "relayed");
    assert_eq!(reports(&s, &helper).len(), 3);
    let long_id = "界".repeat(86);
    for (offset, invalid) in [(60_005, ""), (60_006, ""), (60_007, long_id.as_str()), (60_008, long_id.as_str())] {
        complete(offset, invalid);
    }
    assert_eq!(reports(&s, &helper).len(), 7);
    assert_eq!(s.hub.ext.store.state(&state_key).unwrap().unwrap()["handled_final_messages"],
        json!(["reported", "relayed", "new"]));

    for i in 0..64 {
        complete(61_000 + i, &format!("id-{i}"));
    }
    let window = s.hub.ext.store.state(&state_key).unwrap().unwrap();
    assert_eq!(window["handled_final_messages"], json!((0..64).map(|i| format!("id-{i}")).collect::<Vec<_>>()));
    complete(62_000, "id-63");
    complete(62_001, "reported");
    assert_eq!(reports(&s, &helper).len(), 72);
}

#[tokio::test]
async fn gui_helper_relays_identical_content_ids_from_distinct_turns() {
    let s = server().await;
    let _host = host(s.ctx.clone(), Arc::new(Mutex::new(Recorded::default())));
    let lead = lead(&s).await;
    let helper = dispatch(&s, &lead, "same-content-gui").await;
    let key = format!("helper:{}", helper.key);
    let mut legacy = s.hub.ext.store.state(&key).unwrap().unwrap();
    legacy["handled_final_messages"] = json!({"same-hash": true});
    s.hub.ext.store.set_state(&key, &legacy).unwrap();
    let start = crate::now_ms();
    for offset in 0..2 {
        super::relay::observe_helper(&s.hub, helper.id, "session.turn_completed", &json!({
            "outcome":"idle", "turn_id":format!("{}:{}", helper.id, start + offset),
            "final_message":{"id":"same-hash","text":"OK"},
        }));
    }
    let messages = reports(&s, &helper);
    assert_eq!(messages.len(), 2);
    assert!(messages.iter().all(|message| message.content == "OK"
        && message.title.as_deref().is_some_and(|title| title.starts_with("回复："))));
}

#[tokio::test]
async fn a_reported_helper_never_echoes_its_conclusion_on_exit() {
    let s = server().await;
    let _host = host(s.ctx.clone(), Arc::new(Mutex::new(Recorded::default())));
    let lead = lead(&s).await;
    let helper = dispatch(&s, &lead, "reported-exit").await;
    let state_key = format!("helper:{}", helper.key);
    let mut legacy = s.hub.ext.store.state(&state_key).unwrap().unwrap();
    let payload = json!({"outcome":"idle","turn_id":format!("{}:{}", helper.id, crate::now_ms()),"final_message":{"text":"Historical conclusion"}});
    own_report(&s, &helper.key, &lead.principal, "own-report-before-cleanup", "状态：完成");
    super::relay::observe_helper(&s.hub, helper.id, "session.turn_completed", &payload);
    assert_eq!(s.hub.ext.store.state(&state_key).unwrap().unwrap()["reported"], true);

    // Simulate an older build that checked the turn and advanced its watermark.
    legacy["synced"] = json!(crate::now_ms() + 3 * 86_400_000);
    s.hub.ext.store.set_state(&state_key, &legacy).unwrap();
    assert_eq!(super::relay::worktree_decision_target(&s.hub, helper.id).unwrap().0, lead.principal);
    super::relay::observe_helper(&s.hub, helper.id, "session.exited", &payload);
    super::relay::observe_helper(&s.hub, helper.id, "session.turn_completed", &payload);
    assert_eq!(reports(&s, &helper).len(), 1);
    assert_eq!(s.hub.ext.store.state(&state_key).unwrap().unwrap()["reported"], true);
}

#[tokio::test]
async fn a_helper_report_between_principal_aliases_suppresses_exit_echo() {
    let s = server().await;
    let _host = host(s.ctx.clone(), Arc::new(Mutex::new(Recorded::default())));
    let lead = lead(&s).await;
    let helper = dispatch(&s, &lead, "alias-exit").await;
    s.hub.store.save_document("dsh-session-index", 0, json!({"native_sessions":[
        {"session_id":helper.key,"dsh_session_id":"alias-child"},
        {"session_id":lead.principal,"dsh_session_id":"alias-parent"}
    ]})).unwrap();
    for principal in ["alias-child", "alias-parent", "unrelated-child"] {
        s.hub.store.register(crate::messaging::model::RegisterRequest {
            session_id: principal.into(), title: principal.into(), runtime: "kode".into(),
            owner_token: s.hub.store.db_token(principal).unwrap(),
        }).unwrap();
    }
    own_report(&s, "unrelated-child", "alias-parent", "unrelated-report", "状态：完成");
    assert!(super::relay::worktree_decision_target(&s.hub, helper.id).is_none());
    own_report(&s, "alias-child", "alias-parent", "alias-report", "状态：完成");
    super::relay::observe_helper(&s.hub, helper.id, "session.exited", &json!({}));
    assert!(reports(&s, &helper).is_empty());
    assert_eq!(super::relay::worktree_decision_target(&s.hub, helper.id).unwrap().0, lead.principal);
}

#[tokio::test]
async fn a_helper_with_a_closed_board_task_does_not_echo_on_exit() {
    let s = server().await;
    let _host = host(s.ctx.clone(), Arc::new(Mutex::new(Recorded::default())));
    let lead = lead(&s).await;
    let helper = dispatch(&s, &lead, "closed-board-exit").await;
    let bot = crate::messaging::bots::roster(&s.hub).unwrap().1.bots[0].id.clone();
    let (_, task) = tasks(&s, json!({"action":"upsert","task":{
        "bot":bot,"title":"Completed task","status":"done",
        "session":{"runtime":"gui","session_id":helper.native}
    }})).await;
    assert_eq!(task["task"]["session_id"], helper.id, "{task}");
    assert!(task["task"]["closed"].is_u64(), "{task}");
    assert!(s.hub.ext.store.tasks_by_session(helper.id).unwrap().is_empty());
    super::relay::observe_helper(&s.hub, helper.id, "session.exited", &json!({"final_message":{"text":"Old board result"}}));
    super::relay::observe_helper(&s.hub, helper.id, "session.turn_completed", &json!({
        "outcome":"error","turn_id":"late-error","error":"Old board failure",
    }));
    assert!(reports(&s, &helper).is_empty());
}

#[tokio::test]
async fn an_unreported_helper_sends_one_exit_fallback() {
    let s = server().await;
    let _host = host(s.ctx.clone(), Arc::new(Mutex::new(Recorded::default())));
    let lead = lead(&s).await;
    let helper = dispatch(&s, &lead, "unreported-exit").await;
    let payload = json!({"final_message":{"text":"Last progress"}});
    super::relay::observe_helper(&s.hub, helper.id, "session.exited", &payload);
    let state_key = format!("helper:{}", helper.key);
    let mut record = s.hub.ext.store.state(&state_key).unwrap().unwrap();
    assert_eq!(record["exit_notified"], true);
    super::relay::observe_helper(&s.hub, helper.id, "session.exited", &payload);
    super::relay::observe_helper(&s.hub, helper.id, "session.turn_completed", &json!({"outcome":"idle"}));

    // A replay after sending but before persisting the flag also deduplicates.
    record.as_object_mut().unwrap().remove("exit_notified");
    s.hub.ext.store.set_state(&state_key, &record).unwrap();
    super::relay::observe_helper(&s.hub, helper.id, "session.exited", &json!({"final_message":{"text":"Changed snapshot"}}));
    assert_eq!(s.hub.ext.store.state(&state_key).unwrap().unwrap()["exit_notified"], true);
    let messages = reports(&s, &helper);
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].idempotency_key, format!("helper.{}.exit", helper.id));
    assert!(messages[0].content.contains("Last progress"));
    assert_eq!(messages[0].in_reply_to.as_deref(), Some(helper.assignment.as_str()));
    assert!(super::relay::worktree_decision_target(&s.hub, helper.id).is_none());
}

#[tokio::test]
async fn a_legacy_helper_exit_receipt_is_terminal() {
    let s = server().await;
    let _host = host(s.ctx.clone(), Arc::new(Mutex::new(Recorded::default())));
    let lead = lead(&s).await;
    let helper = dispatch(&s, &lead, "legacy-exit").await;
    use crate::messaging::model::{Address, SendRequest};
    let mut request = SendRequest {
        relation: None,
        source: Some(helper.key.clone()),
        target: Address { node_id: s.hub.node_id().into(), session_id: lead.principal.clone() },
        content: "A previously relayed exit".into(),
        title: None,
        idempotency_key: format!("helper.{}.exit.progress", helper.id + 1),
        in_reply_to: Some(helper.assignment.clone()),
        interrupt: false,
        ttl_seconds: 86_400,
    };
    s.hub.send(&helper.key, request.clone()).unwrap();
    assert!(!s.hub.store.has_helper_exit(&helper.key, &helper.assignment).unwrap());
    request.idempotency_key = format!("helper.{}.exit.123", helper.id + 1);
    s.hub.send(&helper.key, request).unwrap();
    super::relay::observe_helper(&s.hub, helper.id, "session.exited", &json!({}));
    assert_eq!(reports(&s, &helper).len(), 2);
    assert_eq!(s.hub.ext.store.state(&format!("helper:{}", helper.key)).unwrap().unwrap()["exit_notified"], true);
}

#[tokio::test]
async fn a_reported_helper_can_be_interrupted_and_conclude_a_follow_up() {
    let s = server().await;
    let _host = host(s.ctx.clone(), Arc::new(Mutex::new(Recorded::default())));
    let lead = lead(&s).await;
    let helper = dispatch(&s, &lead, "reported-follow-up").await;
    let turn = format!("{}:{}", helper.id, crate::now_ms());
    own_report(&s, &helper.key, &lead.principal, "first-turn-progress", "Progress");
    let observe = |topic, payload| super::relay::observe_helper(&s.hub, helper.id, topic, &payload);
    observe("session.turn_completed", json!({"outcome":"idle","turn_id":turn}));
    for _ in 0..2 {
        observe("session.turn_completed", json!({"outcome":"interrupted","turn_id":turn,"reason":"restart"}));
        observe("session.resume_failed", json!({"boot":3,"error":"Host unavailable"}));
    }
    let next = format!("{}:{}", helper.id, crate::now_ms()+1);
    observe("session.turn_completed", json!({"outcome":"idle","turn_id":next,"final_message":{"text":"Follow-up result"}}));
    let messages = reports(&s, &helper);
    assert_eq!(messages.len(), 4, "{messages:?}");
    assert!(messages.iter().any(|m| m.content == "Follow-up result"));
    assert!(messages.iter().any(|m| m.content.contains("Host unavailable")));
    assert!(messages.iter().any(|m| m.content.contains("应用重启打断")));
}

#[tokio::test]
async fn a_helper_a_restart_cut_off_is_reported_to_its_parent_and_still_concludes_later() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let lead = lead(&s).await;
    let cut = dispatch(&s, &lead, "restart-cut").await;
    // Kode restarted: its turn state is gone and the Host republishes only
    // the idle that closes the turn, marked with what cut it off.
    publish_as(&s.ctx, &cut.native, "claude", "idle", json!([
        {"key":"log:8","kind":"session.status","payload":{"status":"idle","restart_interrupted":"restart"}}
    ]));
    let blocked = messages_to(&s, &lead.principal, "the blocked receipt", |m| m.source.session_id == cut.key).await;
    assert_eq!(blocked.in_reply_to.as_deref(), Some(cut.assignment.as_str()), "the receipt answers the assignment");
    assert_eq!(blocked.title.as_deref(), Some("子会话受阻 · Audit-构建"));
    assert_eq!(blocked.content, "【子会话受阻 · Audit-构建】应用重启打断了执行它的会话「Fixture」的这一轮，它还没有结论。\n应用启动后 Kode 会让它续跑，完成后会再回报；如果它一直没有回报，请重新派发或自行接手。");
    // The continued turn concludes and is relayed as before, as a second reply to the same assignment.
    publish_as(&s.ctx, &cut.native, "claude", "idle", json!(turn("r2", Some("Resumed after the restart."))));
    let conclusion = messages_to(&s, &lead.principal, "the conclusion", |m| m.source.session_id == cut.key && m.content == "Resumed after the restart.").await;
    assert_eq!(conclusion.in_reply_to.as_deref(), Some(cut.assignment.as_str()));
    assert_eq!(conclusion.title.as_deref(), Some("回复：Audit-构建"));
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert_eq!(reports(&s, &cut).len(), 2, "{:?}", reports(&s, &cut));

    // A continuation that could not run says why.
    let failed = dispatch(&s, &lead, "restart-failed").await;
    publish_as(&s.ctx, &failed.native, "claude", "idle", json!([
        {"key":"log:9","kind":"session.status","payload":{"status":"idle","restart_interrupted":"resume_failed","error":"no rollout found for thread id 7"}}
    ]));
    let blocked = messages_to(&s, &lead.principal, "the failed continuation", |m| m.source.session_id == failed.key).await;
    assert_eq!(blocked.content, "【子会话受阻 · Audit-构建】应用重启后 Kode 试图让「Fixture」继续被中断的这一轮，但没有成功：no rollout found for thread id 7\nKode 已记录这次失败；可以先用 kode_sessions_send 让它继续，或重新派发、自行接手。");

    // With automatic continuation off, the receipt does not promise one.
    crate::messaging::integrations::change(&s.hub, crate::messaging::integrations::Change { auto_resume_interrupted: Some(false), ..Default::default() }).unwrap();
    let manual = dispatch(&s, &lead, "restart-manual").await;
    publish_as(&s.ctx, &manual.native, "claude", "idle", json!([
        {"key":"log:10","kind":"session.status","payload":{"status":"idle","restart_interrupted":"restart"}}
    ]));
    let blocked = messages_to(&s, &lead.principal, "the receipt without continuation", |m| m.source.session_id == manual.key).await;
    assert_eq!(blocked.content, "【子会话受阻 · Audit-构建】应用重启打断了执行它的会话「Fixture」的这一轮，它还没有结论。\n自动续跑已关闭，可以用 kode_sessions_send 让它继续；如果它一直没有回报，请重新派发或自行接手。");
}

#[tokio::test]
async fn a_helper_turn_that_ends_without_a_conclusion_is_reported_as_blocked() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let lead = lead(&s).await;
    let helper = dispatch(&s, &lead, "silent-1").await;
    publish_as(&s.ctx, &helper.native, "claude", "idle", json!(turn("s1", None)));
    let blocked = messages_to(&s, &lead.principal, "the blocked receipt", |m| m.source.session_id == helper.key).await;
    assert_eq!(blocked.in_reply_to.as_deref(), Some(helper.assignment.as_str()));
    assert_eq!(blocked.title.as_deref(), Some("子会话受阻 · Audit-构建"));
    assert_eq!(blocked.content, "【子会话受阻 · Audit-构建】执行它的会话「Fixture」结束了这一轮，但没有留下文字结论。\n请用 kode_sessions_send 问它结果，或重新派发。");
    // A turn that does conclude is relayed unchanged.
    publish_as(&s.ctx, &helper.native, "claude", "idle", json!(turn("s2", Some("CI waits on a cold cache."))));
    let conclusion = messages_to(&s, &lead.principal, "the conclusion", |m| m.source.session_id == helper.key && m.content == "CI waits on a cold cache.").await;
    assert_eq!(conclusion.title.as_deref(), Some("回复：Audit-构建"));
    inputs_containing(&recorded, "CI waits on a cold cache.").await;
}

#[tokio::test]
async fn a_continuation_the_host_could_not_run_is_deduplicated_by_error_fingerprint() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let lead = lead(&s).await;
    let helper = dispatch(&s, &lead, "resume-1").await;
    let url = format!("{}/api/v1/messaging/runtime/resume-failed", s.url);
    let report = |session: &str, boot: u64, attempt: u64| reqwest::Client::new().post(format!("{url}?attempt={attempt}")).bearer_auth(ADMIN)
        .json(&json!({"runtime":"gui","session_id":session,"error":"cannot open the session","boot":boot}));
    assert_eq!(reqwest::Client::new().post(&url).json(&json!({"runtime":"gui","session_id":helper.native,"error":"e","boot":1})).send().await.unwrap().status(), reqwest::StatusCode::UNAUTHORIZED);
    assert_eq!(report("gui:unknown", 1, 0).send().await.unwrap().status(), reqwest::StatusCode::NOT_FOUND);
    report(&helper.native, 7, 0).send().await.unwrap().error_for_status().unwrap();
    let receipt = messages_to(&s, &lead.principal, "the unfinished continuation", |m| m.source.session_id == helper.key).await;
    assert_eq!(receipt.in_reply_to.as_deref(), Some(helper.assignment.as_str()));
    assert_eq!(receipt.content, "【子会话受阻 · Audit-构建】应用重启后 Kode 试图让「Fixture」继续被中断的这一轮，但没有成功：cannot open the session\nKode 已记录这次失败；可以先用 kode_sessions_send 让它继续，或重新派发、自行接手。");
    assert_eq!(s.hub.ext.store.last_lifecycle_event(helper.id).unwrap().unwrap().kind, "session.resume_failed", "the attempt is part of the session's event log");
    // A new Host boot with the same error fingerprint is still the same failure.
    report(&helper.native, 8, 0).send().await.unwrap().error_for_status().unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert_eq!(reports(&s, &helper).len(), 1);
    assert_eq!(s.hub.ext.store.last_resume_failure(helper.id).unwrap().unwrap()["attempt"], 0);
    // An explicit retry advances the attempt and may notify again.
    report(&helper.native, 9, 1).send().await.unwrap().error_for_status().unwrap();
    messages_to(&s, &lead.principal, "the explicit retry", |m| m.source.session_id == helper.key && reports(&s, &helper).len() == 2).await;
}

#[tokio::test]
async fn an_open_task_uses_the_task_channel_and_a_closed_task_never_falls_back_to_the_helper() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let lead = lead(&s).await;
    let helper = dispatch(&s, &lead, "task-channel").await;
    let (_, roster) = super::super::bots::roster(&s.hub).unwrap();
    let bot = roster.bots[0].id.clone();
    let (status, task) = tasks(&s, json!({"action":"upsert","task":{
        "bot":bot,"title":"Board task","session":{"runtime":"gui","session_id":helper.native}
    }})).await;
    assert!(status.is_success(), "{task}");
    let task_id = task["task"]["id"].as_str().unwrap().to_owned();
    let url = format!("{}/api/v1/messaging/runtime/resume-failed?attempt=0", s.url);
    let report = |error: &str| reqwest::Client::new().post(&url).bearer_auth(ADMIN)
        .json(&json!({"runtime":"gui","session_id":helper.native,"error":error,"boot":11}));
    report("board resume failure").send().await.unwrap().error_for_status().unwrap();
    let notice = messages_to(&s, &lead.principal, "the board resume failure", |m| m.content.contains("board resume failure")).await;
    assert!(notice.content.contains("【任务 · Board task】"), "{}", notice.content);
    assert!(notice.content.contains("续跑失败"), "{}", notice.content);
    let task_notices = s.hub.store.messages().unwrap().into_iter()
        .filter(|m| m.content.contains("board resume failure")).count();
    assert_eq!(task_notices, 1, "the open task gets one task-channel notice");
    assert_eq!(s.hub.ext.store.last_resume_failure(helper.id).unwrap().unwrap()["fingerprint"].as_str().map(str::len), Some(16));

    let (status, _) = tasks(&s, json!({"action":"upsert","task":{"id":task_id,"status":"cancelled"}})).await;
    assert!(status.is_success());
    report("after board cancel").send().await.unwrap().error_for_status().unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(s.hub.store.messages().unwrap().iter().all(|m| !m.content.contains("after board cancel")),
        "a closed board task must not fall back to the historical helper channel");
}

#[tokio::test]
async fn restart_recovery_check_blocks_closed_tasks_and_terminal_lifecycle_states() {
    let s = server().await;
    let work = tempfile::tempdir().unwrap();
    let kit = legacy_bot(&s, json!({"name":"Kit","backend_key":"claude"}), work.path()).await;
    let bot = kit["saved_id"].as_str().unwrap().to_owned();
    let workspaces = s.hub.store.document("workspaces").unwrap();
    let workspace_revision = workspaces["revision"].as_u64().unwrap_or(0);
    let mut workspace_value = workspaces["value"].clone();
    if !workspace_value.is_object() {
        workspace_value = json!({
            "version": 2,
            "tables": {"workspaces": {}},
            "global": {"initialized": true, "workspaceIds": [], "archivedSessionIds": [], "pinnedSessionIds": []}
        });
    }
    if !workspace_value["global"].is_object() {
        workspace_value["global"] = json!({"initialized": true, "workspaceIds": [], "archivedSessionIds": [], "pinnedSessionIds": []});
    }
    workspace_value["global"]["archivedSessionIds"] = json!(["dsh:archived"]);
    s.hub.store.save_document("workspaces", workspace_revision, workspace_value).unwrap();
    let lifecycle = s.hub.store.document("session-lifecycle").unwrap();
    let revision = lifecycle["revision"].as_u64().unwrap_or(0);
    s.hub.store.save_document("session-lifecycle", revision, json!({
        "version": 2,
        "sessions": {
            "dsh:done": {"state":"done"},
            "dsh:archived": {"state":"archived"},
            "dsh:purged": {"state":"purged"}
        }
    })).unwrap();

    let (_, closed) = tasks(&s, json!({"action":"upsert","task":{
        "bot":bot,"title":"Closed task","session":{"runtime":"dsh","session_id":"dsh:closed"}
    }})).await;
    let closed_id = closed["task"]["id"].as_str().unwrap().to_owned();
    let (status, _) = tasks(&s, json!({"action":"upsert","task":{"id":closed_id,"status":"cancelled"}})).await;
    assert!(status.is_success());
    let (status, _) = tasks(&s, json!({"action":"upsert","task":{
        "bot":bot,"title":"Open task","session":{"runtime":"dsh","session_id":"dsh:open"}
    }})).await;
    assert!(status.is_success());

    let response: Value = reqwest::Client::new()
        .post(format!("{}/api/v1/messaging/runtime/recovery-check", s.url))
        .bearer_auth(ADMIN)
        .json(&json!({
            "runtime":"dsh",
            "session_ids":["dsh:closed","dsh:done","dsh:archived","dsh:purged","dsh:open","dsh:ordinary"]
        }))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let blocked: std::collections::HashMap<String, String> = response["blocked"].as_array().unwrap().iter()
        .map(|row| (row["session_id"].as_str().unwrap().to_owned(), row["reason"].as_str().unwrap().to_owned()))
        .collect();
    assert_eq!(blocked.get("dsh:closed").map(String::as_str), Some("task_closed"));
    assert_eq!(blocked.get("dsh:done").map(String::as_str), Some("lifecycle_done"));
    assert_eq!(blocked.get("dsh:archived").map(String::as_str), Some("lifecycle_archived"));
    assert_eq!(blocked.get("dsh:purged").map(String::as_str), Some("lifecycle_purged"));
    assert!(!blocked.contains_key("dsh:open"), "open tasks stay recoverable: {response}");
    assert!(!blocked.contains_key("dsh:ordinary"), "ordinary sessions stay recoverable: {response}");
}

#[tokio::test]
async fn closing_a_board_task_tells_its_dsh_host_to_forget_restart_intent() {
    let s = server().await;
    let work = tempfile::tempdir().unwrap();
    let kit = legacy_bot(&s, json!({"name":"Kit","backend_key":"claude"}), work.path()).await;
    let bot = kit["saved_id"].as_str().unwrap().to_owned();
    publish_runtime(&s, "dsh", "dsh:1", json!({"title":"DSH task","status":"idle"}), json!([])).await;
    let commands = Arc::new(Mutex::new(Vec::<Value>::new()));
    let watched = commands.clone();
    let ctx = s.ctx.clone();
    let host = tokio::spawn(async move {
        loop {
            let batch = ctx.runtimes.claim_wait("dsh", BOOT, std::time::Duration::from_secs(3)).await.unwrap();
            for command in batch["commands"].as_array().unwrap() {
                watched.lock().push(command.clone());
                ctx.runtimes.settle("dsh", BOOT, command["id"].as_str().unwrap(), json!({"value":{"accepted":true}})).unwrap();
            }
        }
    });
    let (_, task) = tasks(&s, json!({"action":"upsert","task":{
        "bot":bot,"title":"Close me","session":{"runtime":"dsh","session_id":"dsh:1"}
    }})).await;
    let id = task["task"]["id"].as_str().unwrap().to_owned();
    let (status, _) = tasks(&s, json!({"action":"upsert","task":{"id":id,"status":"cancelled"}})).await;
    assert!(status.is_success());
    for _ in 0..60 {
        if commands.lock().iter().any(|command| command["kind"] == "forget_restart") { break }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    host.abort();
    let cleared = commands.lock().iter().any(|command| {
        command["kind"] == "forget_restart"
            && command["session_id"] == s.ctx.runtimes.snapshot(task["task"]["session_id"].as_u64().unwrap()).unwrap()["runtime_session_id"]
    });
    assert!(cleared, "closing the task sends forget_restart to DSH: {:?}", *commands.lock());
}

#[tokio::test]
async fn a_helper_that_stopped_without_reporting_is_raised_once_and_a_stalled_one_per_window() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    // This test publishes its own statuses. A delayed prompt update could
    // overwrite the busy fixture before the reminder scan sees it.
    let _host = host_with_prompt_settle(s.ctx.clone(), recorded, false);
    let lead = lead(&s).await;
    let minute = 60_000u64;
    let orphan = 10 * minute;
    let stall = 2 * 3_600_000u64;
    // Dispatched, but its turn never began.
    let never = dispatch(&s, &lead, "scan-never").await;
    // Its turn ended while Kode was down: the log holds the start and nothing since.
    let silent = dispatch(&s, &lead, "scan-silent").await;
    publish_as(&s.ctx, &silent.native, "claude", "idle", json!([{"key":"q1","kind":"session.status","payload":{"status":"busy"}}]));
    wait_lifecycle(&s, silent.id, "session.turn_started").await;
    // Running, but without an event for as long as a stalled board task.
    let stalled = dispatch(&s, &lead, "scan-stalled").await;
    publish_as(&s.ctx, &stalled.native, "claude", "busy", json!([{"key":"q2","kind":"session.status","payload":{"status":"busy"}}]));
    wait_lifecycle(&s, stalled.id, "session.turn_started").await;
    // Waiting on a question its parent has not seen.
    let waiting = dispatch(&s, &lead, "scan-waiting").await;
    publish_as(&s.ctx, &waiting.native, "claude", "idle", json!([
        {"key":"q3","kind":"session.status","payload":{"status":"busy"}},
        {"key":"q4","kind":"ask_user_question","payload":{"question":"Which cache should I clear?"}},
    ]));
    wait_lifecycle(&s, waiting.id, "session.awaiting").await;

    // Renew the fixture lease and hold its clock still while advancing the
    // reminder clock. The simulated hours of silence are session activity only.
    let host_now = crate::now_ms();
    s.ctx.runtimes.claim("gui", BOOT).unwrap();
    let now = crate::now_ms();
    let last_active = s.ctx.runtimes.activity(&[stalled.id])[&stalled.id].last_active_at;
    let stalled_state = format!("helper:{}", stalled.key);
    let mut record = s.hub.ext.store.state(&stalled_state).unwrap().unwrap();
    record["reported"] = json!(true);
    record["conclusion_relayed"] = json!(true);
    s.hub.ext.store.set_state(&stalled_state, &record).unwrap();
    let first_stall = last_active + stall;
    let check = |at: u64| super::relay::check_with(&s.hub, at, host_now, orphan, 24 * 3_600_000, stall);
    check(now + orphan - minute);
    assert!(reports(&s, &never).is_empty() && reports(&s, &silent).is_empty() && reports(&s, &waiting).is_empty(), "nothing is raised before the quiet window has passed");
    check(now + orphan + minute);
    for helper in [&never, &silent] {
        let raised = messages_to(&s, &lead.principal, "the helper that stopped without reporting", |m| m.source.session_id == helper.key).await;
        assert!(raised.content.contains("分钟没有运行，也没有就这项委派作出回报"), "{}", raised.content);
    }
    let asked = messages_to(&s, &lead.principal, "the helper waiting on an answer", |m| m.source.session_id == waiting.key).await;
    assert!(asked.content.contains("在等人处理") && asked.content.contains("Which cache should I clear?"), "{}", asked.content);
    assert!(reports(&s, &stalled).is_empty(), "a running helper is given the stall window");
    for helper in [&never, &silent, &waiting] {
        assert!(reports(&s, helper)[0].in_reply_to.as_deref() == Some(helper.assignment.as_str()));
    }
    // The same quiet stretch is not raised twice.
    check(now + 3 * orphan);
    assert!(reports(&s, &never).len() == 1 && reports(&s, &silent).len() == 1 && reports(&s, &waiting).len() == 1);

    check(first_stall - 1);
    assert!(reports(&s, &stalled).is_empty(), "the full stall window must elapse");
    check(first_stall);
    let stuck = messages_to(&s, &lead.principal, "the stalled helper", |m| m.source.session_id == stalled.key).await;
    assert_eq!(stuck.content, "【子会话卡住 · Audit-构建】执行它的会话「Fixture」正在运行，但已经 2 小时没有动静。\n请用 kode_sessions_send 问问进展或换个办法推进；需要用户的话请告诉用户。");
    check(first_stall + stall - 1);
    assert_eq!(reports(&s, &stalled).len(), 1);
    check(first_stall + stall);
    assert_eq!(reports(&s, &stalled).len(), 2, "a helper that stays quiet is raised once per stall window");

    record["exit_notified"] = json!(true);
    s.hub.ext.store.set_state(&stalled_state, &record).unwrap();
    check(first_stall + 3 * stall);
    assert_eq!(reports(&s, &stalled).len(), 2, "an exited helper is not stalled");

    // A helper that concludes after all reports its conclusion and is raised no more.
    publish_as(&s.ctx, &silent.native, "claude", "idle", json!(turn("q9", Some("Found it late."))));
    messages_to(&s, &lead.principal, "the late conclusion", |m| m.source.session_id == silent.key && m.content == "Found it late.").await;
    check(first_stall + stall + orphan);
    assert_eq!(reports(&s, &silent).len(), 2, "{:?}", reports(&s, &silent));
}

#[tokio::test]
async fn a_helper_of_an_offline_host_is_raised_as_stopped_and_old_silence_is_not_news() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let lead = lead(&s).await;
    let minute = 60_000u64;
    // Its last status was busy, but nothing is left to run it.
    let offline = dispatch(&s, &lead, "scan-offline").await;
    publish_as(&s.ctx, &offline.native, "claude", "busy", json!([{"key":"q5","kind":"session.status","payload":{"status":"busy"}}]));
    wait_lifecycle(&s, offline.id, "session.turn_started").await;
    // Dispatched days ago and silent ever since: its parent has moved on.
    let forgotten = dispatch(&s, &lead, "scan-forgotten").await;
    let key = format!("helper:{}", forgotten.key);
    let mut record = s.hub.ext.store.state(&key).unwrap().unwrap();
    record["created"] = json!(crate::now_ms() - 30 * 3_600_000);
    s.hub.ext.store.set_state(&key, &record).unwrap();
    s.ctx.runtimes.release("gui", BOOT).unwrap();

    let now = crate::now_ms();
    super::relay::check_with(&s.hub, now + 11 * minute, now, 10 * minute, 24 * 3_600_000, 2 * 3_600_000);
    let raised = messages_to(&s, &lead.principal, "the helper of an offline Host", |m| m.source.session_id == offline.key).await;
    assert!(raised.content.contains("分钟没有运行，也没有就这项委派作出回报"), "{}", raised.content);
    assert!(reports(&s, &forgotten).is_empty(), "{:?}", reports(&s, &forgotten));
}

fn git_in(dir: &std::path::Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git").arg("-C").arg(dir).args(args).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

#[tokio::test]
async fn helpers_start_in_their_own_worktree_and_are_reminded_to_merge_back() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let http = reqwest::Client::new();
    let work = tempfile::tempdir().unwrap();
    let work_path = kode_core::pty::simplify_windows_path(&work.path().canonicalize().unwrap());
    let repo = work_path.join("app");
    std::fs::create_dir_all(&repo).unwrap();
    git_in(&repo, &["init", "-q", "-b", "main"]);
    std::fs::create_dir_all(work_path.join("hooks")).unwrap();
    for (name, value) in [("user.name", "Kode Test"), ("user.email", "kode@example.com"), ("commit.gpgsign", "false"), ("core.autocrlf", "false"), ("core.hooksPath", work_path.join("hooks").to_str().unwrap())] {
        git_in(&repo, &["config", name, value]);
    }
    std::fs::write(repo.join("README.md"), "hello\n").unwrap();
    git_in(&repo, &["add", "-A"]);
    git_in(&repo, &["commit", "-q", "-m", "initial"]);
    let managed = work_path.join("managed");
    crate::messaging::integrations::change(&s.hub, crate::messaging::integrations::Change { worktree_root_dir: Some(managed.to_string_lossy().into()), ..Default::default() }).unwrap();
    s.hub.store.save_document("workspaces", 0, json!({"version":2,"tables":{"workspaces":{"app":{"path":repo,"title":"app","sessionIds":[]}}},"global":{"initialized":true,"workspaceIds":["app"],"archivedSessionIds":[],"pinnedSessionIds":[]}})).unwrap();

    let published: Value = http.post(format!("{}/api/v1/messaging/runtime/publish", s.url)).bearer_auth(ADMIN)
        .json(&json!({"runtime":"gui","boot_id":BOOT,"sessions":[{"session_id":"gui:main","dto":{"title":"Lead","backend_key":"claude","status":"idle","cwd":repo},"events":[]}]}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let main = published["sessions"][0]["id"].as_u64().unwrap();
    let credential: Value = http.post(format!("{}/api/v1/messaging/native/{main}/credential", s.url)).bearer_auth(ADMIN).send().await.unwrap().json().await.unwrap();
    let token = credential["token"].as_str().unwrap().to_owned();
    let tools: Value = http.get(format!("{}/api/v1/messaging/session-tools", s.url)).bearer_auth(&token).send().await.unwrap().json().await.unwrap();
    let create_tool = tools["tools"].as_array().unwrap().iter().find(|t| t["name"] == "kode_sessions_create").unwrap();
    assert!(create_tool["inputSchema"]["properties"]["worktree"].is_object());
    let rejected = http.post(format!("{}/api/v1/messaging/session-tools/call", s.url)).bearer_auth(&token)
        .json(&json!({"name":"kode_sessions_create","arguments":{"title":"修复-登录","task":"Fix login","idempotency_key":"wt-bad","cwd":repo,"runtime":"tui","worktree":{"merge_policy":"yolo"}}}))
        .send().await.unwrap();
    assert_eq!(rejected.status(), reqwest::StatusCode::BAD_REQUEST);

    let spawned: Value = http.post(format!("{}/api/v1/messaging/session-tools/call", s.url)).bearer_auth(&token)
        .json(&json!({"name":"kode_sessions_create","arguments":{"title":"修复-登录","task":"Fix login","idempotency_key":"wt-1","cwd":repo,"runtime":"tui","worktree":{"branch":"feat/login"}}}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let helper = spawned["target"]["session_id"].as_str().unwrap().to_owned();
    let path = std::path::PathBuf::from(spawned["worktree"]["path"].as_str().unwrap());
    assert!(path.starts_with(managed.join("app")), "{spawned}");
    assert_eq!(spawned["worktree"]["branch"], "feat/login");
    assert_eq!(spawned["worktree"]["base_branch"], "main");
    assert_eq!(spawned["worktree"]["merge_policy"], "sync_primary");
    assert_eq!(spawned["cwd"], spawned["worktree"]["path"]);
    assert_eq!(recorded.lock().creates[0]["cwd"], spawned["worktree"]["path"], "the session starts inside the worktree");
    let listed = git_in(&repo, &["worktree", "list", "--porcelain"]);
    assert!(listed.contains(&format!("locked kode:{helper}")), "{listed}");
    assert_eq!(git_in(&path, &["config", "--worktree", "--get", "kode.ownerSession"]), helper);
    let index = s.hub.store.document("session-index").unwrap();
    let parents = index["value"]["worktreeParents"].as_object().expect("worktree parent recorded");
    assert_eq!(parents.values().next().unwrap(), "app", "{index}");
    let scanned: Value = http.get(format!("{}/api/v1/messaging/worktrees", s.url)).bearer_auth(ADMIN).query(&[("session_id", helper.as_str())])
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let row = &scanned["repositories"][0]["worktrees"][0];
    assert_eq!(row["owner_session_id"], helper.as_str(), "{scanned}");
    assert_eq!(row["lifecycle"], "clean");
    assert_eq!(row["cleanable"], false, "its session is still running");
    let forbidden = http.get(format!("{}/api/v1/messaging/worktrees", s.url)).bearer_auth(&token).send().await.unwrap();
    assert_eq!(forbidden.status(), reqwest::StatusCode::FORBIDDEN, "worktree administration needs the admin token");

    // The helper commits and ends its turn: it is reminded to merge back.
    std::fs::write(path.join("login.rs"), "fn login() {}\n").unwrap();
    git_in(&path, &["add", "-A"]);
    git_in(&path, &["commit", "-q", "-m", "fix login"]);
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    let publication: Publication = serde_json::from_value(json!({"runtime":"gui","boot_id":BOOT,"sessions":[{"session_id":"gui:1:1","dto":{"title":"Fixture","backend_key":"claude","status":"idle","cwd":path},"events":[
        {"key":"w1a","kind":"session.status","payload":{"status":"busy"}},
        {"key":"w1b","kind":"message","payload":{"id":"w1b","role":"assistant","text":"Login fixed."}},
        {"key":"w1c","kind":"session.status","payload":{"status":"idle"}},
    ]}]})).unwrap();
    s.ctx.runtimes.publish(&s.ctx, publication).unwrap();
    let reminder = messages_to(&s, &helper, "the worktree reminder", |m| m.source.session_id == "kode:notice:worktree").await;
    assert!(reminder.content.contains("feat/login") && reminder.content.contains("多 1 个提交"), "{}", reminder.content);
    assert_eq!(reminder.title.as_deref(), Some("Worktree 提醒"));
    assert!(!reminder.interrupt);
}

#[tokio::test]
async fn file_changes_wake_a_bot_but_its_own_edits_do_not() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let repo = tempfile::tempdir().unwrap();
    let kit = legacy_bot(&s, json!({"name":"Kit","persona":"p","backend_key":"claude","permission_ceiling":"default"}), std::env::temp_dir()).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    watches(&s, json!({"action":"upsert","bot":kit_id,"spec":{"name":"Docs","on":{"topic":"fs.changed","match":{"workspace":repo.path(),"paths":"docs/**"}},"do":"Check the docs.","policy":{"coalesce_secs":1}}})).await;
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    std::fs::create_dir_all(repo.path().join("docs")).unwrap();
    std::fs::write(repo.path().join("docs/a.md"), "a").unwrap();
    std::fs::write(repo.path().join("docs/b.md"), "b").unwrap();

    let view = until(&s, "a file-triggered run", |v| v["runs"].as_array().unwrap().iter().any(|r| r["status"] == "running")).await;
    let real = kode_core::pty::simplify_windows_path(&repo.path().canonicalize().unwrap());
    assert_eq!(view["runs"][0]["workspace"].as_str(), real.to_str(), "the run works where the files changed");
    assert_eq!(recorded.lock().creates[0]["cwd"].as_str(), real.to_str());
    // The run edits docs itself: that must not queue another run.
    std::fs::write(repo.path().join("docs/c.md"), "c").unwrap();
    tokio::time::sleep(std::time::Duration::from_secs(4)).await;
    let view = until(&s, "runs", |_| true).await;
    assert_eq!(view["runs"].as_array().unwrap().len(), 1, "{}", view["runs"]);
}

async fn tasks(s: &Server, change: Value) -> (reqwest::StatusCode, Value) {
    let response = reqwest::Client::new().post(format!("{}/api/v1/messaging/workbench/bot-tasks", s.url)).bearer_auth(ADMIN).json(&change).send().await.unwrap();
    (response.status(), response.json().await.unwrap())
}

async fn notify_main(s: &Server, body: Value) -> reqwest::Response {
    reqwest::Client::new()
        .post(format!("{}/api/v1/messaging/workbench/notify-main", s.url))
        .bearer_auth(ADMIN)
        .json(&body)
        .send()
        .await
        .unwrap()
}

async fn inputs_containing(recorded: &Arc<Mutex<Recorded>>, needle: &str) -> String {
    for _ in 0..100 {
        if let Some(found) = recorded.lock().inputs.iter().find(|t| t.contains(needle)).cloned() {
            return found;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("no input contains {needle}: {:?}", recorded.lock().inputs);
}

#[tokio::test]
async fn a_bot_follows_the_conversation_doing_its_task_and_plans_wait_for_approval() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let kit = bots(&s, json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude"}})).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    publish_as(&s.ctx, "gui:main", "claude", "idle", json!([]));
    bots(&s, json!({"action":"set_main_session","id":kit_id,"session":{"runtime":"gui","session_id":"gui:main"}})).await;
    publish_as(&s.ctx, "gui:worker", "claude", "idle", json!([]));

    let (status, body) = tasks(&s, json!({"action":"upsert","task":{"bot":kit_id,"title":""}})).await;
    assert_eq!(status, 400, "{body}");
    let (status, body) = tasks(&s, json!({"action":"upsert","task":{"bot":kit_id,"title":"Fix login","session":{"runtime":"gui","session_id":"gui:worker"}}})).await;
    assert!(status.is_success(), "{body}");
    let task = body["task"].clone();
    assert_eq!(task["status"], "in_progress", "linking a conversation starts the task");
    let id = task["id"].as_str().unwrap().to_owned();

    publish_as(&s.ctx, "gui:worker", "claude", "idle", json!([
        {"key":"w1","kind":"session.status","payload":{"status":"busy"}},
        {"key":"w2","kind":"message","payload":{"id":"w2","role":"assistant","text":"Login fixed, tests pass."}},
        {"key":"w3","kind":"session.status","payload":{"status":"idle"}},
    ]));
    let posted = inputs_containing(&recorded, "【任务 · Fix login】").await;
    assert!(posted.contains("Login fixed, tests pass.") && posted.contains("bot_task_update") && posted.contains("不要直接报 task_id"), "{posted}");

    let (_, done) = tasks(&s, json!({"action":"upsert","task":{"id":id,"status":"done"}})).await;
    assert!(done["task"]["closed"].is_u64());
    let view = until(&s, "the task in the watch view", |v| v["tasks"].as_array().is_some_and(|t| t.iter().any(|t| t["status"] == "done"))).await;
    assert_eq!(view["tasks"][0]["title"], "Fix login");

    let (_, plan) = tasks(&s, json!({"action":"upsert","task":{"bot":kit_id,"kind":"plan","title":"Ship v2","status":"needs_user","payload":{"steps":[{"title":"Write migration"},{"title":"Update docs","detail":"README"}]}}})).await;
    let plan_id = plan["task"]["id"].as_str().unwrap().to_owned();
    let (status, _) = tasks(&s, json!({"action":"approve","id":id})).await;
    assert_eq!(status, 400, "a finished task is not approvable");
    let (status, body) = tasks(&s, json!({"action":"approve","id":super::tasks::short_id(&plan_id),"note":"先做迁移"})).await;
    assert!(status.is_success(), "{body}");
    let decisions = super::pa_decision_journal::recent(&s.hub, 2, |e| e.target_id == plan_id).unwrap();
    assert_eq!(decisions.len(), 2);
    assert_eq!(decisions[1].decision_kind,"delivery_or_plan_steered");
    assert_eq!(decisions[0].decision_kind, "plan_approved");
    assert_eq!(decisions[0].user_note, "先做迁移");
    let started = inputs_containing(&recorded, "【计划已批准 · Ship v2】").await;
    assert!(started.contains("先做迁移") && started.contains("Write migration") && started.contains("task_id=") && started.contains("README") && started.contains("不要直接报 task_id"), "{started}");
    let view = until(&s, "the plan's steps", |v| v["tasks"].as_array().unwrap().iter().filter(|t| t["status"] == "planned").count() == 2).await;
    assert!(view["tasks"].as_array().unwrap().iter().any(|t| t["title"] == "Update docs" && t["detail"] == "README"));

    let (_, draft) = tasks(&s, json!({"action":"upsert","task":{"bot":kit_id,"kind":"outbound","title":"发给研发群","status":"needs_user","payload":{"channel":"wecom","chat_id":"g1","content":"hi"}}})).await;
    let (status, _) = tasks(&s, json!({"action":"approve","id":draft["task"]["id"]})).await;
    assert_eq!(status, 400, "drafted messages are sent by the front end, not approved here");
    tasks(&s, json!({"action":"reject","id":draft["task"]["short_id"],"note":"语气太硬"})).await;
    let told = inputs_containing(&recorded, "你起草的消息没有发送").await;
    assert!(told.contains("语气太硬") && told.contains("不要直接报 task_id"), "{told}");

    let progress: Value = reqwest::Client::new().get(format!("{}/api/v1/messaging/workbench/progress?bot={kit_id}", s.url)).bearer_auth(ADMIN).send().await.unwrap().json().await.unwrap();
    let worker = progress["sessions"].as_array().unwrap().iter().find(|row| row["title"] == "Fixture" && row["turns"] == 1).cloned();
    assert_eq!(worker.map(|w| w["last_said"].clone()), Some(json!("Login fixed, tests pass.")), "{progress}");
    assert_eq!(progress["tasks"].as_array().unwrap().len(), 3, "{progress}");
}

#[tokio::test]
async fn accepting_or_rejecting_a_needs_user_task_wakes_the_partner_and_resets_stall_state() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let kit = bots(&s, json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude"}})).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    publish_as(&s.ctx, "gui:main", "claude", "idle", json!([]));
    bots(&s, json!({"action":"set_main_session","id":kit_id,"session":{"runtime":"gui","session_id":"gui:main"}})).await;

    let (_, created) = tasks(&s, json!({"action":"upsert","task":{
        "bot": kit_id,
        "title": "Confirm customer repro",
        "status": "needs_user",
        "reason": "等待客户补日志",
    }})).await;
    let task_id = created["task"]["id"].as_str().unwrap().to_owned();
    assert_eq!(created["task"]["status"], "needs_user");

    // Simulate a task linked to an old session: accepting it must refresh the
    // activity/stall markers and preserve the reason when no note is supplied.
    let mut stored = s.hub.ext.store.task(&task_id).unwrap().unwrap();
    stored.session_id = Some(42);
    stored.last_activity = 1;
    stored.nudged = 1;
    s.hub.ext.store.save_task(&stored).unwrap();

    let (status, accepted) = tasks(&s, json!({"action":"upsert","task":{"id":task_id,"status":"in_progress","reason":"","detail":"old detail"}})).await;
    assert!(status.is_success(), "{accepted}");
    assert_eq!(accepted["task"]["status"], "in_progress");
    assert_eq!(accepted["task"]["reason"], "等待客户补日志");
    assert!(accepted["task"]["last_activity"].as_u64().unwrap() > 1, "{accepted}");
    assert!(accepted["task"]["nudged"].as_u64().unwrap() > 1, "{accepted}");
    let told = inputs_containing(&recorded, "【用户已同意 · Confirm customer repro】").await;
    assert!(told.contains(&format!("task_id={}", super::tasks::short_id(task_id.as_ref()))) && told.contains("不要直接报 task_id"), "{told}");
    assert!(!told.contains("用户备注："), "{told}");

    let (_, created) = tasks(&s, json!({"action":"upsert","task":{
        "bot": kit_id,
        "title": "Cancel this request",
        "status": "needs_user",
        "reason": "等待用户决定",
    }})).await;
    let reject_id = created["task"]["id"].as_str().unwrap().to_owned();
    let (status, rejected) = tasks(&s, json!({"action":"upsert","task":{"id":reject_id,"status":"cancelled","reason":"Rejected","note":"不需要了"}})).await;
    assert!(status.is_success(), "{rejected}");
    assert_eq!(rejected["task"]["status"], "cancelled");
    assert_eq!(rejected["task"]["reason"], "Rejected");
    let events = super::pa_decision_journal::recent(&s.hub, 10, |e| e.bot_id == kit_id).unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].user_action, "cancel");
    assert_eq!(events[0].user_note, "不需要了");
    assert_eq!(events[1].user_action, "resume");
    assert!(events[1].user_note.is_empty());
    let mut profile = kode_relay_protocol::PaCognitiveProfile::default();
    profile.private_scopes.push(kode_relay_protocol::PaPrivateScope {
        scope_kind: kode_relay_protocol::PaPrivateScopeKind::Session,
        scope_id: "42".into(), pa_private: true,
    });
    let doc = s.hub.store.document("pa-local").unwrap();
    s.hub.store.save_document("pa-local", doc["revision"].as_u64().unwrap_or_default(),
        json!({"profile":profile})).unwrap();
    super::pa_decision_journal::record(&s.hub, &stored, "task_needs_user_resolved", "note", "private");
    assert_eq!(super::pa_decision_journal::recent(&s.hub, 10, |e| e.bot_id == kit_id).unwrap().len(), 2);
    let told = inputs_containing(&recorded, "【用户已拒绝 · Cancel this request】").await;
    assert!(told.contains(&format!("task_id={}", super::tasks::short_id(reject_id.as_ref()))) && told.contains("用户备注：不需要了") && told.contains("不要直接报 task_id"), "{told}");
}

#[tokio::test]
async fn bot_task_update_from_needs_user_does_not_self_echo_user_decision_notices() {
    use super::session_tools::{CallerCtx, exec_bot_task_update};

    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let work = tempfile::tempdir().unwrap();
    let kit = bots(&s, json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude","workspaces":[work.path()]}})).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    let main = publish_runtime(
        &s,
        "gui",
        "gui:main",
        json!({"title":"Kit","backend_key":"claude","status":"idle","cwd":work.path()}),
        json!([]),
    )
    .await;
    let main_id = main["sessions"][0]["id"].as_u64().unwrap();
    let main_principal = format!("kode:runtime:gui:{main_id}");
    bots(&s, json!({"action":"set_main_session","id":kit_id,"session":{"runtime":"gui","session_id":"gui:main"}})).await;
    let bot = crate::messaging::bots::resolve(&s.hub, &kit_id).unwrap().0;
    let caller = CallerCtx {
        session_id: "gui:main".into(),
        runtime: "gui".into(),
        runtime_id: Some(main_id),
        cwd: None,
        backend_key: Some("claude".into()),
        permission_mode: None,
    };

    // External HTTP JSON must still reject unknown fields, including the internal flag.
    let spoof = reqwest::Client::new()
        .post(format!("{}/api/v1/messaging/workbench/bot-tasks", s.url))
        .bearer_auth(ADMIN)
        .json(&json!({
            "action": "upsert",
            "task": {"bot": kit_id, "title": "Spoof", "user_initiated": true}
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        spoof.status(),
        reqwest::StatusCode::UNPROCESSABLE_ENTITY,
        "user_initiated must not deserialize from external JSON"
    );

    // Partner MCP `exec_bot_task_update` moving `needs_user -> in_progress / cancelled`
    // must NOT emit any `user_decision` notice (nor preserve a cleared reason via UI fallback).
    let waiting_resume = exec_bot_task_update(
        &s.hub,
        &caller,
        &bot,
        &json!({"title":"Partner resumes itself","status":"needs_user","reason":"等待用户提供密钥"}),
    )
    .unwrap();
    let resume_id = waiting_resume["task_id"].as_str().unwrap().to_owned();
    let resumed = exec_bot_task_update(
        &s.hub,
        &caller,
        &bot,
        &json!({"task_id":resume_id,"status":"in_progress","reason":""}),
    )
    .unwrap();
    assert_eq!(resumed["task"]["status"], "in_progress");
    assert_eq!(resumed["task"]["reason"], "", "internal empty reason clears the waiting note");

    let waiting_cancel = exec_bot_task_update(
        &s.hub,
        &caller,
        &bot,
        &json!({"title":"Partner cancels itself","status":"needs_user","reason":"等待用户拍板"}),
    )
    .unwrap();
    let cancel_id = waiting_cancel["task_id"].as_str().unwrap().to_owned();
    let cancelled = exec_bot_task_update(
        &s.hub,
        &caller,
        &bot,
        &json!({"task_id":cancel_id,"status":"cancelled","reason":"伙伴已确认无需执行"}),
    )
    .unwrap();
    assert_eq!(cancelled["task"]["status"], "cancelled");
    assert_eq!(cancelled["task"]["reason"], "伙伴已确认无需执行");

    let user_decisions = || {
        s.hub
            .store
            .messages()
            .unwrap()
            .into_iter()
            .filter(|m| m.idempotency_key.contains(".user_decision."))
            .collect::<Vec<_>>()
    };
    assert!(user_decisions().is_empty(), "partner MCP updates must not emit user_decision notices");
    assert!(
        recorded.lock().inputs.iter().all(|t| !t.contains("【用户已同意") && !t.contains("【用户已拒绝")),
        "no fallback runtime input may carry a fake user decision: {:?}",
        recorded.lock().inputs
    );

    // User HTTP `Change::Upsert` moving `needs_user -> in_progress / cancelled` still emits `user_decision`.
    let (_, user_waiting_accept) = tasks(&s, json!({
        "action": "upsert",
        "task": {"bot": kit_id, "title": "User approves task", "status": "needs_user", "reason": "待用户确认"}
    })).await;
    let user_accept_id = user_waiting_accept["task"]["id"].as_str().unwrap().to_owned();
    let (status, user_accepted) = tasks(&s, json!({
        "action": "upsert",
        "task": {"id": user_accept_id, "status": "in_progress", "reason": ""}
    })).await;
    assert!(status.is_success(), "{user_accepted}");
    assert_eq!(user_accepted["task"]["reason"], "待用户确认");

    let (_, user_waiting_reject) = tasks(&s, json!({
        "action": "upsert",
        "task": {"bot": kit_id, "title": "User cancels task", "status": "needs_user", "reason": "待用户确认"}
    })).await;
    let user_reject_id = user_waiting_reject["task"]["id"].as_str().unwrap().to_owned();
    let (status, user_rejected) = tasks(&s, json!({
        "action": "upsert",
        "task": {"id": user_reject_id, "status": "cancelled", "reason": "暂不推进"}
    })).await;
    assert!(status.is_success(), "{user_rejected}");
    assert_eq!(user_rejected["task"]["reason"], "暂不推进");

    let decisions = user_decisions();
    assert_eq!(decisions.len(), 2, "{decisions:?}");
    assert!(decisions.iter().any(|m| {
        m.target.session_id == main_principal
            && m.idempotency_key.starts_with(&format!("task.{user_accept_id}.user_decision.in_progress."))
            && m.content.contains("【用户已同意 · User approves task】")
    }));
    assert!(decisions.iter().any(|m| {
        m.target.session_id == main_principal
            && m.idempotency_key.starts_with(&format!("task.{user_reject_id}.user_decision.cancelled."))
            && m.content.contains("【用户已拒绝 · User cancels task】")
            && m.content.contains("用户备注：暂不推进")
    }));
}

#[tokio::test]
async fn notify_main_api_queues_a_keyed_message_to_the_partner_main() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let work = tempfile::tempdir().unwrap();
    let kit = bots(&s, json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude","workspaces":[work.path()]}})).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    let main = publish_runtime(
        &s,
        "gui",
        "gui:main",
        json!({"title":"Kit","backend_key":"claude","status":"idle","cwd":work.path()}),
        json!([]),
    )
    .await;
    let main_id = main["sessions"][0]["id"].as_u64().unwrap();
    let main_principal = format!("kode:runtime:gui:{main_id}");
    bots(&s, json!({"action":"set_main_session","id":kit_id,"session":{"runtime":"gui","session_id":"gui:main"}})).await;

    let body = json!({
        "owner_partner_id": kit_id,
        "text": "请处理企微群消息",
        "key": "wecom-chat.auto.uat_123",
        "task_id": "uat_123",
        "partner_task_id": "task-1",
    });
    let first = notify_main(&s, body.clone()).await;
    assert_eq!(first.status(), reqwest::StatusCode::OK);
    let accepted: Value = first.json().await.unwrap();
    assert_eq!(accepted["ok"], true);
    assert_eq!(accepted["delivery"], "accepted");

    let replay = notify_main(&s, body).await;
    assert_eq!(replay.status(), reqwest::StatusCode::OK);
    let replay: Value = replay.json().await.unwrap();
    assert_eq!(replay["ok"], true);

    let messages = s.hub.store.messages().unwrap();
    let notices: Vec<_> = messages.iter().filter(|message| message.idempotency_key == "wecom-chat.auto.uat_123").collect();
    assert_eq!(notices.len(), 1, "replaying the same key must not deliver twice");
    assert_eq!(notices[0].target.session_id, main_principal);
    assert_eq!(notices[0].content, "请处理企微群消息");

    let (_, created) = tasks(&s, json!({
        "action":"upsert","task":{"bot":kit_id,"title":"Notification task"}
    })).await;
    let task = &created["task"];
    for id in [&task["short_id"], &task["id"]] {
        let response = notify_main(&s, json!({
            "owner_partner_id":kit_id,"text":"Canonical task notice","task_id":id,
        })).await;
        assert!(response.status().is_success());
    }
    let key = format!("notify-main.{}", task["id"].as_str().unwrap());
    let messages = s.hub.store.messages().unwrap();
    assert_eq!(messages.iter().filter(|message| message.idempotency_key == key).count(), 1);

}

#[tokio::test]
async fn notify_main_api_validates_requests_and_falls_back_to_live_main_input() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let kit = bots(&s, json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude"}})).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();

    let unknown = notify_main(&s, json!({"owner_partner_id":"missing","text":"x","key":"notify.unknown"})).await;
    assert_eq!(unknown.status(), reqwest::StatusCode::NOT_FOUND);
    let empty = notify_main(&s, json!({"owner_partner_id":kit_id,"text":"  ","key":"notify.empty"})).await;
    assert_eq!(empty.status(), reqwest::StatusCode::BAD_REQUEST);
    let no_main = notify_main(&s, json!({"owner_partner_id":kit_id,"text":"x","key":"notify.no-main"})).await;
    assert_eq!(no_main.status(), reqwest::StatusCode::CONFLICT);

    publish_as(&s.ctx, "gui:main", "claude", "idle", json!([]));
    bots(&s, json!({"action":"set_main_session","id":kit_id,"session":{"runtime":"gui","session_id":"gui:main"}})).await;
    let accepted = notify_main(&s, json!({
        "owner_partner_id": kit_id,
        "text": "请处理未读消息",
        "task_id": "uat_999",
    }))
    .await;
    assert_eq!(accepted.status(), reqwest::StatusCode::OK);
    let body: Value = accepted.json().await.unwrap();
    assert_eq!(body["ok"], true);
    assert_eq!(body["delivery"], "accepted");
    let input = inputs_containing(&recorded, "请处理未读消息").await;
    assert_eq!(input, "请处理未读消息");
}

#[tokio::test]
async fn workspace_access_waits_for_human_review() {
    let s = server().await;
    let directory = tempfile::tempdir().unwrap();
    let path = kode_core::pty::simplify_windows_path(&directory.path().canonicalize().unwrap()).to_string_lossy().into_owned();
    crate::messaging::workspaces::local(&s.hub, crate::messaging::workspaces::Command::Create {
        path: path.clone(), title: Some("Review project".into()),
    }).unwrap();
    let created = bots(&s, json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude"}})).await;
    let id = created["saved_id"].as_str().unwrap();
    let read = || crate::messaging::bots::resolve(&s.hub, id).unwrap().0;
    let propose = |action| super::session_tools::propose_workspaces(&s.hub, &read(), &json!({
        "action": action, "workspaces": ["Review project"], "reason":"Review files",
    })).unwrap_or_else(|error| panic!("{}", error.1));
    let add = propose("add");
    assert_eq!(add["task"]["status"], "needs_user");
    assert!(read().workspaces.is_empty());
    let (status, approved) = tasks(&s, json!({"action":"approve","id":add["task"]["id"]})).await;
    assert!(status.is_success(), "{approved}");
    assert_eq!(approved["task"]["status"], "done");
    assert_eq!(read().workspaces, vec![path.clone()]);
    let prompt = crate::messaging::bot_prompt::effective_prompt(&s.hub, &read());
    assert!(prompt.contains(&path) && prompt.contains("bot_workspaces_propose"));

    let remove = propose("remove");
    let (status, rejected) = tasks(&s, json!({"action":"reject","id":remove["task"]["id"]})).await;
    assert!(status.is_success(), "{rejected}");
    assert_eq!(rejected["task"]["status"], "cancelled");
    bots(&s, json!({"action":"upsert","bot":{"id":id,"name":"Kit edited","backend_key":"claude"}})).await;
    assert_eq!(read().workspaces, vec![path]);
    bots(&s, json!({"action":"upsert","bot":{"id":id,"name":"Kit edited","backend_key":"claude","workspaces":[]}})).await;
    assert!(read().workspaces.is_empty());
}

#[tokio::test]
async fn approved_workspace_clone_registers_and_associates_idempotently() {
    let s = server().await;
    let fixture = tempfile::tempdir().unwrap();
    let origin = fixture.path().join("origin.git");
    assert!(std::process::Command::new("git").args(["init", "--bare"]).arg(&origin)
        .output().unwrap().status.success());
    let target = fixture.path().join("checkout");
    let created = bots(&s, json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude"}})).await;
    let id = created["saved_id"].as_str().unwrap();
    let read = || crate::messaging::bots::resolve(&s.hub, id).unwrap().0;
    let propose = |args| super::session_tools::propose_workspaces(&s.hub, &read(), &args);
    let args = json!({"action":"add","workspaces":[target],"git_url":origin,"name":"Checkout","reason":"Review"});
    for invalid in ["-u malicious", "ext::command"] {
        let mut bad_args = args.clone();
        bad_args["git_url"] = json!(invalid);
        assert!(propose(bad_args).is_err());
    }
    std::fs::create_dir(&target).unwrap();
    std::fs::write(target.join("conflict"), "keep").unwrap();
    assert!(propose(args.clone()).is_err());
    std::fs::remove_file(target.join("conflict")).unwrap();
    let home = dirs::home_dir().unwrap();
    let home_request = propose(json!({"action":"add","workspaces":["~/"],"register_workspace":false}))
        .unwrap_or_else(|error| panic!("{}", error.1));
    assert_eq!(home_request["task"]["payload"]["workspace_access"]["requested"][0], json!(kode_core::pty::simplify_windows_path(&home.canonicalize().unwrap())));
    let mut registered_id = None;
    for _ in 0..2 {
        let request = propose(args.clone()).unwrap_or_else(|error| panic!("{}", error.1));
        let (status, approved) = tasks(&s, json!({"action":"approve","id":request["task"]["id"]})).await;
        assert!(status.is_success(), "{approved}");
        assert_eq!(approved["task"]["status"], "done");
        assert!(target.join(".git").is_dir());
        let path = kode_core::pty::simplify_windows_path(&target.canonicalize().unwrap()).to_string_lossy().into_owned();
        assert_eq!(read().workspaces, vec![path.clone()]);
        let list = crate::messaging::workspaces::local(&s.hub, crate::messaging::workspaces::Command::List).unwrap();
        let matches: Vec<_> = list["workspaces"].as_array().unwrap().iter().filter(|row| row["path"] == path).collect();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0]["title"], "Checkout");
        if let Some(id) = &registered_id { assert_eq!(&matches[0]["id"], id); }
        registered_id = Some(matches[0]["id"].clone());
    }
}

#[tokio::test]
async fn missing_worktree_catalog_entries_are_filtered_and_unregistered() {
    use crate::messaging::workspaces::{self, Command};
    let s = server().await;
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("worktrees");
    let orphan = root.join("orphan");
    crate::messaging::worktrees::tests::create_live_checkout(&root);
    let live = root.join("live");
    let outside = temp.path().join("unrelated");
    let mut ids = vec![];
    for path in [&orphan, &live, &outside] {
        std::fs::create_dir_all(path).unwrap();
        let row = workspaces::local(&s.hub, Command::Create {
            path: path.to_string_lossy().into_owned(), title: None,
        }).unwrap();
        ids.push(row["workspace_id"].clone());
    }
    std::fs::remove_dir(&orphan).unwrap();
    std::fs::remove_dir(&outside).unwrap();
    let catalog = super::session_tools::workspace_catalog(&s.hub);
    assert!(catalog.iter().any(|row| row["id"] == ids[1]));
    assert!(catalog.iter().all(|row| row["id"] != ids[0] && row["id"] != ids[2]));
    workspaces::unregister_missing_worktrees(&s.hub, &root, &[]).unwrap();
    let list = workspaces::local(&s.hub, Command::List).unwrap();
    let rows = list["workspaces"].as_array().unwrap();
    assert!(rows.iter().all(|row| row["id"] != ids[0]));
    assert!(rows.iter().any(|row| row["id"] == ids[1]));
    assert!(rows.iter().all(|row| row["id"] != ids[2]));
    assert!(s.hub.store.document("workspaces").unwrap()["value"]["tables"]["workspaces"].get(ids[2].as_str().unwrap()).is_some());
}

#[tokio::test]
async fn quiet_hours_hold_bot_notifications_and_release_them_as_one() {
    let s = server().await;
    let kit = bots(&s, json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude"}})).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    let rex = bots(&s, json!({"action":"upsert","bot":{"name":"Rex","backend_key":"codex"}})).await;
    let rex_id = rex["saved_id"].as_str().unwrap();
    use chrono::Timelike;
    let now = chrono::Local::now();
    let start = format!("{:02}:{:02}", (now.hour() + 23) % 24, now.minute());
    let end = format!("{:02}:{:02}", (now.hour() + 1) % 24, now.minute());
    bots(&s, json!({"action":"set_quiet_hours","quiet_hours":{"start":start,"end":end}})).await;
    let mut feed = s.hub.ext.ui.subscribe();
    super::attention::notify(&s.hub, &kit_id, "kit:waiting", "Kit 在等你处理", "x", "warning", None, None);
    super::attention::notify(&s.hub, &kit_id, "kit:done", "任务完成", "y", "success", None, Some("修复通知摘要"));
    super::attention::notify(&s.hub, rex_id, "rex:done", "Rex 完成了", "z", "success", None, None);
    for count in [1, 2, 1] {
        let event = feed.try_recv().unwrap();
        assert_eq!(event["type"], "bot-notifications-updated");
        assert_eq!(event["notification_unread"], count);
    }
    assert!(feed.try_recv().is_err(), "quiet hours suppress the alert, not the unread count");
    bots(&s, json!({"action":"mark_notifications_read","id":rex_id})).await;
    assert_eq!(feed.try_recv().unwrap()["notification_unread"], 0);
    assert_eq!(feed.try_recv().unwrap()["type"], "notification-close");
    bots(&s, json!({"action":"set_quiet_hours","quiet_hours":null})).await;
    super::attention::release_held(&s.hub);
    let digest = feed.try_recv().expect("one digest after quiet hours");
    assert_eq!(digest["type"], "notify");
    assert_eq!(digest["bot"], kit_id);
    assert_eq!(digest["title"], "Kit");
    assert_eq!(digest["subtitle"], "免打扰摘要 · 2 条");
    assert!(digest["body"].as_str().unwrap().contains("Kit 在等你处理"), "{digest}");
    assert!(digest["body"].as_str().unwrap().contains("任务完成 · 修复通知摘要"), "{digest}");
    assert!(!digest["body"].as_str().unwrap().contains("Rex"), "{digest}");
    super::attention::release_held(&s.hub);
    assert!(feed.try_recv().is_err());

    super::attention::notify_report(&s.hub, &kit_id, "turn-42", "**任务完成**", 42);
    let report = feed.try_recv().expect("desktop report");
    assert_eq!(report["bot_id"], kit_id);
    assert_eq!(report["bot_name"], "Kit");
    assert_eq!(report["bot_agent_type"], "claude");
    assert!(report["avatar"].is_null());
    assert_eq!(report["body"], "**任务完成**");
    assert_eq!(report["body_plain"], "任务完成");
    assert_eq!(report["id"], format!("report:{kit_id}:turn-42"));
    assert_eq!(report["group"], format!("bot:{kit_id}"));
    assert_eq!(report["subtitle"], "完成报告");
    assert_eq!(report["silent"], false);
    assert_eq!(report["session_id"], 42);
    assert_eq!(report["desktop_only"], true);
}

#[tokio::test]
async fn notification_close_ignores_blank_targets_instead_of_closing_the_group() {
    let s = server().await;
    let mut feed = s.hub.ext.ui.subscribe();
    for id in ["", " \t\n"] {
        super::attention::close_notification(&s.hub, "kit", Some(id));
    }
    assert!(matches!(feed.try_recv(), Err(tokio::sync::broadcast::error::TryRecvError::Empty)));
}

#[tokio::test]
async fn watch_awaiting_clear_closes_only_the_current_notice() {
    let s = server().await;
    let bot = bots(&s, json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude"}})).await;
    let bot = bot["saved_id"].as_str().unwrap();
    let session = publish(&s.ctx, "busy", json!([]))["sessions"][0]["id"].as_u64().unwrap();
    let store = &s.hub.ext.store;
    store.insert_run(&super::store::RunRecord {
        id: "waiting-run".into(), watch_id: "w1".into(), bot: bot.into(), status: "running".into(),
        trigger: json!({}), session_id: None, session_uuid: None, workspace: None,
        summary: String::new(), error: None, seen: false, started: crate::now_ms(), finished: None,
    }).unwrap();
    store.run_started("waiting-run", session, None).unwrap();
    let mut feed = s.hub.ext.ui.subscribe();
    async fn receive(feed: &mut tokio::sync::broadcast::Receiver<Value>, kind: &str) -> Value {
        tokio::time::timeout(std::time::Duration::from_secs(4), async {
            loop {
                let message = feed.recv().await.unwrap();
                if message["type"] == kind { return message; }
            }
        }).await.unwrap()
    }
    s.hub.ext.append(session, "session.awaiting", json!({"summary":"**First**"})).unwrap();
    let first = receive(&mut feed, "notify").await;
    assert_eq!(first["subtitle"], "关注任务等待处理");
    assert_eq!(first["body"], "**First**");
    assert_eq!(first["body_plain"], "First");
    s.hub.ext.append(session, "session.awaiting", json!({"summary":"Second"})).unwrap();
    assert_eq!(receive(&mut feed, "notification-close").await["target_id"], first["id"]);
    let second = receive(&mut feed, "notify").await;
    assert_ne!(first["id"], second["id"]);
    s.hub.ext.append(session, "session.awaiting_cleared", json!({})).unwrap();
    let close = receive(&mut feed, "notification-close").await;
    assert_eq!(close["group"], format!("bot:{bot}"));
    assert_eq!(close["target_id"], second["id"]);
}

#[tokio::test]
async fn desktop_report_normalizes_a_child_target_and_keeps_keyed_bot_routing() {
    let s = server().await;
    let saved = bots(&s, json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude"}})).await;
    let id = saved["saved_id"].as_str().unwrap();
    bots(&s, json!({"action":"set_main_session","id":id,"session":{"runtime":"dsh","session_id":"session-root"}})).await;
    let published = publish_runtime(&s, "dsh", "session-root", json!({"status":"idle"}), json!([])).await;
    let root = published["sessions"][0]["id"].as_u64().unwrap();
    let published = publish_runtime(&s, "dsh", "session-child", json!({"status":"idle"}), json!([])).await;
    let child = published["sessions"][0]["id"].as_u64().unwrap();
    let store = &s.hub.store;
    let document = store.document(crate::messaging::session_tree::DOCUMENT).unwrap();
    let tree = json!({"links": {
        "session-child": {"parent":"session-helper","kind":"subtask"},
        "session-helper": {"parent":"session-root","kind":"helper"}
    }});
    let updated = store.save_document(crate::messaging::session_tree::DOCUMENT, document["revision"].as_u64().unwrap(), tree.clone()).unwrap();
    let mut feed = s.hub.ext.ui.subscribe();
    super::attention::notify_report(&s.hub, id, "turn-1", "Completed", child);
    assert_eq!(feed.try_recv().unwrap()["session_id"], root);
    super::attention::notify(&s.hub, id, "child-report", "任务完成", "【报告】\n**Done**", "success", Some(child), Some("Build"));
    assert_eq!(feed.try_recv().unwrap()["notification_unread"], 1);
    let note = feed.try_recv().unwrap();
    assert_eq!(note["session_id"], "session-root");
    assert_eq!(note["source_session_id"], child);
    assert_eq!(note["title"], "Kit");
    assert_eq!(note["subtitle"], "任务完成");
    assert_eq!(note["body"], "【报告】\n**Done**");
    assert_eq!(note["body_plain"], "任务：Build\nDone");

    let mut cycle = tree;
    cycle["links"]["session-root"] = json!({"parent":"session-child","kind":"helper"});
    store.save_document(crate::messaging::session_tree::DOCUMENT, updated["revision"].as_u64().unwrap(), cycle).unwrap();
    super::attention::notify_report(&s.hub, id, "turn-2", "Completed", child);
    assert!(feed.try_recv().unwrap()["session_id"].is_null());
}

#[tokio::test]
async fn quiet_hours_desktop_reports_preserve_each_partner_and_latest_click_target() {
    let s = server().await;
    let mut partners = std::collections::HashMap::new();
    for (name, session) in [("Kit", 42), ("Rex", 77)] {
        let saved = bots(&s, json!({"action":"upsert","bot":{
            "name":name,"backend_key":"claude","avatar":format!("gallery/{name}")
        }})).await;
        partners.insert(saved["saved_id"].as_str().unwrap().to_owned(), (name, session));
    }
    use chrono::Timelike;
    let now = chrono::Local::now();
    let start = format!("{:02}:{:02}", (now.hour() + 23) % 24, now.minute());
    let end = format!("{:02}:{:02}", (now.hour() + 1) % 24, now.minute());
    bots(&s, json!({"action":"set_quiet_hours","quiet_hours":{"start":start,"end":end}})).await;
    let mut feed = s.hub.ext.ui.subscribe();
    for (id, (_, session)) in &partners {
        super::attention::notify_report(&s.hub, id, "turn-1", "first", 1);
        super::attention::notify_report(&s.hub, id, "turn-2", "second", *session);
    }
    assert!(feed.try_recv().is_err());
    bots(&s, json!({"action":"set_quiet_hours","quiet_hours":null})).await;
    super::attention::release_held(&s.hub);
    for _ in 0..2 {
        let report = feed.try_recv().unwrap();
        let (name, session) = partners.remove(report["bot_id"].as_str().unwrap()).unwrap();
        assert_eq!(report["bot_name"], name);
        assert_eq!(report["avatar"], format!("gallery/{name}"));
        assert_eq!(report["bot_agent_type"], "claude");
        assert_eq!(report["session_id"], session);
        assert_eq!(report["desktop_only"], true);
        assert!(report["notification_id"].is_null());
        assert_eq!(report["body"], "免打扰期间有 2 条完成报告");
    }
    assert!(super::attention::unread(&s.hub).unwrap().is_empty());
    super::attention::release_held(&s.hub);
    assert!(feed.try_recv().is_err());
}

#[tokio::test]
async fn quiet_hours_release_a_complete_digest_for_each_partner() {
    let s = server().await;
    let mut partners = Vec::new();
    for (name, main, total) in [("Kit", "session-kit", 9), ("Rex", "session-rex", 2), ("Mia", "session-mia", 2)] {
        let saved = bots(&s, json!({"action":"upsert","bot":{"name":name,"backend_key":"claude","avatar":format!("gallery/{name}")}})).await;
        let id = saved["saved_id"].as_str().unwrap().to_owned();
        bots(&s, json!({"action":"set_main_session","id":id,"session":{"runtime":"dsh","session_id":main}})).await;
        partners.push((name, id, main, total));
    }
    use chrono::Timelike;
    let now = chrono::Local::now();
    let start = format!("{:02}:{:02}", (now.hour() + 23) % 24, now.minute());
    let end = format!("{:02}:{:02}", (now.hour() + 1) % 24, now.minute());
    bots(&s, json!({"action":"set_quiet_hours","quiet_hours":{"start":start,"end":end}})).await;

    let mut feed = s.hub.ext.ui.subscribe();
    for (name, id, _, total) in &partners {
        for index in 1..=*total {
            let severity = if *name == "Kit" && index == 1 { "warning" } else { "success" };
            let title = format!("{name} message {index}");
            super::attention::notify(&s.hub, id, &title, &title, "details", severity, None, None);
            let update = feed.try_recv().unwrap();
            assert_eq!(update["type"], "bot-notifications-updated");
            assert_eq!(update["bot"], *id);
            assert_eq!(update["notification_unread"], index);
        }
    }
    super::attention::release_held(&s.hub);
    assert!(matches!(feed.try_recv(), Err(tokio::sync::broadcast::error::TryRecvError::Empty)));

    let db = rusqlite::Connection::open(s._root.path().join("messages.ext.sqlite")).unwrap();
    let held_count = || db.query_row("SELECT count(*) FROM bot_notifications WHERE held=1", [], |row| row.get::<_, u64>(0)).unwrap();
    assert_eq!(held_count(), 13);
    bots(&s, json!({"action":"set_quiet_hours","quiet_hours":null})).await;
    super::attention::release_held(&s.hub);
    assert_eq!(held_count(), 0);

    let mut digests = std::collections::HashMap::new();
    let mut notification_ids = std::collections::HashSet::new();
    for _ in &partners {
        let digest = feed.try_recv().expect("one digest for every partner");
        assert_eq!(digest["type"], "notify");
        assert!(notification_ids.insert(digest["notification_id"].as_str().unwrap().to_owned()));
        assert!(digests.insert(digest["bot"].as_str().unwrap().to_owned(), digest).is_none());
    }
    for (name, id, main, total) in partners {
        let digest = &digests[&id];
        assert_eq!(digest["bot_id"], id);
        assert_eq!(digest["bot_name"], name);
        assert_eq!(digest["avatar"], format!("gallery/{name}"));
        assert_eq!(digest["bot_agent_type"], "claude");
        assert_eq!(digest["session_id"], main);
        assert_eq!(digest["title"], name);
        assert_eq!(digest["subtitle"], format!("免打扰摘要 · {total} 条"));
        assert_eq!(digest["severity"], if name == "Kit" { "warning" } else { "info" });
        let body = digest["body"].as_str().unwrap();
        let first = if total > 8 { 2 } else { 1 };
        let mut expected: Vec<_> = (first..=total).rev().map(|i| format!("• {name} message {i}")).collect();
        if total > 8 {
            expected.push("……另有 1 条".into());
        }
        assert_eq!(body, expected.join("\n"));
    }
    super::attention::release_held(&s.hub);
    assert!(matches!(feed.try_recv(), Err(tokio::sync::broadcast::error::TryRecvError::Empty)));
}

#[tokio::test]
async fn bot_notice_unread_is_owner_only_and_clears_every_notice_for_that_bot() {
    let s = server().await;
    let kit = bots(&s, json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude","avatar":"gallery/kit"}})).await;
    let kit = kit["saved_id"].as_str().unwrap();
    let rex = bots(&s, json!({"action":"upsert","bot":{"name":"Rex","backend_key":"codex"}})).await;
    let rex = rex["saved_id"].as_str().unwrap();
    bots(&s, json!({"action":"set_main_session","id":kit,"session":{"runtime":"dsh","session_id":"main"}})).await;
    let mut feed = s.hub.ext.ui.subscribe();
    let notify = |bot, key| super::attention::notify(&s.hub, bot, key, "Done", "Details", "success", Some(42), None);
    notify(kit, "first");
    let count = feed.try_recv().unwrap();
    assert_eq!(count["notification_unread"], 1);
    assert_eq!(count["bot"], kit);
    let alert = feed.try_recv().unwrap();
    assert_eq!(alert["type"], "notify");
    assert!(alert["notification_id"].as_str().unwrap().starts_with("bn_"));
    assert_eq!(alert["bot_id"], kit);
    assert_eq!(alert["bot_name"], "Kit");
    assert_eq!(alert["avatar"], "gallery/kit");
    assert_eq!(alert["bot_agent_type"], "claude");
    assert_eq!(alert["session_id"], "main", "routes to the main conversation");
    assert_eq!(alert["source_session_id"], 42);
    notify(kit, "first");
    assert!(feed.try_recv().is_err(), "retry does not increment or alert");
    notify(kit, "second");
    notify(rex, "first");
    for _ in 0..4 {
        feed.try_recv().unwrap();
    }

    let client = reqwest::Client::new();
    let path = format!("{}/api/v1/messaging/workbench/bots", s.url);
    let token = grant(&s, "team", &["ui.notify"]).await;
    let mark = json!({"action":"mark_notifications_read","id":kit});
    let rejected = client.post(&path).bearer_auth(token).json(&mark).send().await.unwrap();
    assert!(matches!(rejected.status().as_u16(), 401 | 403));
    let roster: Value = client.get(&path).bearer_auth(ADMIN).send().await.unwrap().json().await.unwrap();
    assert_eq!(roster["bots"][0]["notification_unread"], 2);
    assert_eq!(roster["bots"][1]["notification_unread"], 1);
    let updated = bots(&s, mark.clone()).await;
    assert_eq!(updated["bots"][0]["notification_unread"], 0);
    assert_eq!(updated["bots"][1]["notification_unread"], 1);
    let clear = feed.try_recv().unwrap();
    assert_eq!(clear["type"], "bot-notifications-updated");
    assert_eq!(clear["bot"], kit);
    assert_eq!(clear["notification_unread"], 0);
    let close = feed.try_recv().unwrap();
    assert_eq!(close["type"], "notification-close");
    assert_eq!(close["group"], format!("bot:{kit}"));
    assert!(close.get("target_id").is_none());
    bots(&s, mark).await;
    assert_eq!(feed.try_recv().unwrap()["notification_unread"], 0);
    assert_eq!(feed.try_recv().unwrap()["type"], "notification-close");
    notify(kit, "first");
    assert!(feed.try_recv().is_err(), "both operations are idempotent even after read");

    let mut reconnected = client
        .get(format!("{}/api/v1/messaging/extensions/ui/stream", s.url))
        .bearer_auth(ADMIN).send().await.unwrap().error_for_status().unwrap();
    let snapshot = sse_frames(&mut reconnected, &mut String::new(), 1).await;
    assert_eq!(snapshot[0].0, "bot-notifications-snapshot");
    assert_eq!(snapshot[0].2["unread_by_bot"], json!({(rex):1}));
}

/// A finished run nobody has looked at yet, inserted straight into the store
/// so the badge's two halves can be seeded without running a watch dispatcher.
fn unseen_run(id: &str, bot: &str) -> super::store::RunRecord {
    super::store::RunRecord {
        id: id.into(), watch_id: "watch-fixture".into(), bot: bot.into(),
        status: "starting".into(), trigger: json!({}), session_id: None,
        session_uuid: None, workspace: None, summary: String::new(),
        error: None, seen: false, started: 1, finished: None,
    }
}
fn finish(store: &super::store::Store, id: &str, bot: &str) {
    store.insert_run(&unseen_run(id, bot)).unwrap();
    store.finish_run(id, "completed", "done", None).unwrap();
}

#[tokio::test]
async fn mark_notifications_read_clears_the_whole_badge_and_pushes_one_board_change() {
    let s = server().await;
    let kit = bots(&s, json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude"}})).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    let rex = bots(&s, json!({"action":"upsert","bot":{"name":"Rex","backend_key":"codex"}})).await;
    let rex_id = rex["saved_id"].as_str().unwrap().to_owned();
    let store = &s.hub.ext.store;
    finish(store, "run-kit-1", &kit_id);
    finish(store, "run-kit-2", &kit_id);
    finish(store, "run-rex-1", &rex_id);
    // An unfinished run must not be marked seen: it can still become unread.
    store.insert_run(&unseen_run("run-kit-open", &kit_id)).unwrap();
    super::attention::notify(&s.hub, &kit_id, "kit:done", "Done", "details", "success", None, None);
    super::attention::notify(&s.hub, &rex_id, "rex:done", "Done", "details", "success", None, None);

    let before = super::watches::view(&s.hub, None).unwrap();
    assert_eq!(before["unseen"][&kit_id], 2);
    assert_eq!(before["unseen"][&rex_id], 1);
    assert_eq!(super::attention::unread(&s.hub).unwrap().get(&kit_id), Some(&1));

    let mut bus = s.ctx.bus.subscribe();
    let mut ui = s.hub.ext.ui.subscribe();
    let mark = json!({"action":"mark_notifications_read","id":kit_id});
    let updated = bots(&s, mark.clone()).await;
    let kit_row = updated["bots"].as_array().unwrap().iter().find(|row| row["id"] == kit_id).unwrap();
    assert_eq!(kit_row["notification_unread"], 0, "explicit notifications are cleared");
    let after = super::watches::view(&s.hub, None).unwrap();
    assert!(after["unseen"].get(&kit_id).is_none(), "unseen runs are cleared by the same write");
    assert_eq!(after["unseen"][&rex_id], 1, "the clear stays scoped to one partner");
    assert_eq!(after["revision"].as_u64().unwrap(), before["revision"].as_u64().unwrap() + 1, "exactly one board change");
    assert!(store.runs(Some(&kit_id), 50).unwrap().iter().any(|run| run.id == "run-kit-open" && !run.seen), "the open run is untouched");
    assert_eq!(super::attention::unread(&s.hub).unwrap().get(&rex_id), Some(&1));

    let event = loop {
        let received = tokio::time::timeout(std::time::Duration::from_secs(5), bus.recv())
            .await.expect("bot.board.updated emitted").unwrap();
        if received.r#type == "bot.board.updated" { break received; }
    };
    assert_eq!(event.payload["revision"], after["revision"]);
    assert_eq!(ui.try_recv().unwrap()["notification_unread"], 0);
    assert_eq!(ui.try_recv().unwrap()["type"], "notification-close");

    // A repeat with nothing left to clear must not bump the revision or emit
    // another board event: the pushed feed never re-triggers its own writer.
    bots(&s, mark).await;
    assert_eq!(super::watches::view(&s.hub, None).unwrap()["revision"], after["revision"], "a no-op read publishes no board change");
    while let Ok(received) = bus.try_recv() {
        assert_ne!(received.r#type, "bot.board.updated", "no duplicate board push");
    }
}

#[tokio::test]
async fn another_hosts_mark_read_never_clears_the_local_board_or_another_bot() {
    let local = server().await;
    let remote = server().await;
    let kit = bots(&local, json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude"}})).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    let rex = bots(&remote, json!({"action":"upsert","bot":{"name":"Rex","backend_key":"codex"}})).await;
    let rex_id = rex["saved_id"].as_str().unwrap().to_owned();
    finish(&local.hub.ext.store, "run-local", &kit_id);
    finish(&remote.hub.ext.store, "run-remote", &rex_id);

    // The local board is not addressable from the other host at all.
    assert!(super::attention::mark_read(&remote.hub, &kit_id).is_err(), "a remote host cannot name the local partner");
    let local_before = super::watches::view(&local.hub, None).unwrap();
    let remote_before = super::watches::view(&remote.hub, None).unwrap();
    bots(&remote, json!({"action":"mark_notifications_read","id":rex_id})).await;
    assert!(super::watches::view(&remote.hub, None).unwrap()["unseen"].get(&rex_id).is_none(), "the remote host clears its own runs");
    let local_after = super::watches::view(&local.hub, None).unwrap();
    assert_eq!(local_after["unseen"][&kit_id], 1, "the local board's unseen runs survive");
    assert_eq!(local_after["revision"], local_before["revision"], "no local board change from a remote clear");
    assert!(remote_before["revision"].as_u64().unwrap() < super::watches::view(&remote.hub, None).unwrap()["revision"].as_u64().unwrap());

    bots(&local, json!({"action":"mark_notifications_read","id":kit_id})).await;
    assert!(super::watches::view(&local.hub, None).unwrap()["unseen"].get(&kit_id).is_none(), "the local host clears its own runs");
}

#[tokio::test]
async fn removed_default_bot_alias_is_rejected_by_task_and_watch_apis() {
    let s = server().await;
    let kit = bots(&s, json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude"}})).await;
    let kit = kit["saved_id"].as_str().unwrap();
    let client = reqwest::Client::new();
    let uri = |route| format!("{}/api/v1/messaging/workbench/{route}", s.url);
    let task: Value = client.post(uri("bot-tasks")).bearer_auth(ADMIN)
        .json(&json!({"action":"upsert","task":{"bot":kit,"title":"Existing task"}}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let cases = [
        client.get(uri("bot-tasks?bot=default")),
        client.get(uri("watches?bot=default")),
        client.post(uri("bot-tasks")).json(&json!({"action":"upsert","task":{"bot":"default","title":"New task"}})),
        client.post(uri("bot-tasks")).json(&json!({"action":"upsert","task":{"id":task["task"]["id"],"bot":"default","title":"Existing task"}})),
        client.post(uri("watches")).json(&json!({"action":"upsert","bot":"default","spec":{"name":"Test","on":{"topic":"schedule","match":{"cron":"0 9 * * *"}},"do":"Check"}})),
        client.post(uri("watches")).json(&json!({"action":"seen","bot":"default"})),
    ];
    for request in cases {
        let response = request.bearer_auth(ADMIN).send().await.unwrap();
        assert_eq!(response.status().as_u16(), 400);
        let body: Value = response.json().await.unwrap();
        assert!(body["error"].as_str().unwrap().contains("explicit bot id"), "{body}");
    }
}

#[tokio::test]
async fn tui_bot_sessions_expose_orchestration_tools_dispatch_workers_and_coexist_with_dsh() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let http = reqwest::Client::new();
    let workdir = tempfile::tempdir().unwrap();
    let workdir_path = workdir.path().to_string_lossy().into_owned();

    let kit = bots(
        &s,
        json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude","outbound":"draft","permission_ceiling":"acceptEdits"}}),
    )
    .await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();

    // Publish a GUI main session and an unrelated GUI session via HTTP so native credentials exist.
    let pub_res: Value = http
        .post(format!("{}/api/v1/messaging/runtime/publish", s.url))
        .bearer_auth(ADMIN)
        .json(&json!({
            "runtime": "gui",
            "boot_id": BOOT,
            "sessions": [
                {
                    "session_id": "gui:bot-main",
                    "dto": {"title": "Kit", "backend_key": "claude", "status": "idle", "cwd": workdir_path, "session_uuid": "uuid-bot-main"},
                    "events": []
                },
                {
                    "session_id": "gui:plain",
                    "dto": {"title": "Plain", "backend_key": "claude", "status": "idle", "cwd": workdir_path, "session_uuid": "uuid-plain"},
                    "events": []
                }
            ]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let bot_pub_id = pub_res["sessions"][0]["id"].as_u64().unwrap();
    let plain_pub_id = pub_res["sessions"][1]["id"].as_u64().unwrap();

    // Even if main_session was recorded by DSH ("session-dsh-main"), dsh-session-index alias bridges it to GUI ("uuid-bot-main")!
    s.hub
        .store
        .save_document(
            "dsh-session-index",
            0,
            json!({
                "native_sessions": [
                    {"session_id": "uuid-bot-main", "dsh_session_id": "session-dsh-main"}
                ]
            }),
        )
        .unwrap();
    bots(
        &s,
        json!({"action":"set_main_session","id":kit_id,"session":{"runtime":"dsh","session_id":"session-dsh-main"}}),
    )
    .await;

    let bot_cred: Value = http
        .post(format!("{}/api/v1/messaging/native/{bot_pub_id}/credential", s.url))
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let bot_token = bot_cred["token"].as_str().unwrap();

    let plain_cred: Value = http
        .post(format!("{}/api/v1/messaging/native/{plain_pub_id}/credential", s.url))
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let plain_token = plain_cred["token"].as_str().unwrap();

    // Plain session gets orchestration tools, but NOT bot_* tools.
    let plain_tools: Value = http
        .get(format!("{}/api/v1/messaging/session-tools", s.url))
        .bearer_auth(plain_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let plain_names: Vec<&str> = plain_tools["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(plain_names.contains(&"kode_sessions_create"), "{plain_names:?}");
    assert!(!plain_names.contains(&"bot_task_update"), "{plain_names:?}");

    // Bridged TUI bot session gets all 8 orchestration + bot tools!
    let bot_tools: Value = http
        .get(format!("{}/api/v1/messaging/session-tools", s.url))
        .bearer_auth(bot_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let bot_names: Vec<&str> = bot_tools["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    for expected in [
        "kode_sessions_create",
        "kode_progress_snapshot",
        "bot_tasks_list",
        "bot_task_update",
        "bot_plan_propose",
        "bot_schedules_list",
        "bot_schedule_upsert",
        "bot_schedule_delete",
    ] {
        assert!(bot_names.contains(&expected), "missing {expected} in {bot_names:?}");
    }

    let draft = json!({"name":"bot_outbound_draft","arguments":{
        "bot":"foreign","title":"Review draft","payload":{"channel":"wecom","chat_id":"chat","content":"Hello"}
    }});
    let endpoint = format!("{}/api/v1/messaging/session-tools/call", s.url);
    let denied = http.post(&endpoint).bearer_auth(plain_token).json(&draft).send().await.unwrap();
    assert_eq!(denied.status(), 403);
    let saved: Value = http.post(&endpoint).bearer_auth(bot_token).json(&draft)
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(saved["task"]["bot"], kit_id);
    assert_eq!(saved["task"]["kind"], "outbound");
    assert_eq!(saved["task"]["status"], "needs_user");

    // Create a tracked task on the bot's board via session-tools/call.
    let created_task: Value = http
        .post(format!("{}/api/v1/messaging/session-tools/call", s.url))
        .bearer_auth(bot_token)
        .json(&json!({
            "name": "bot_task_update",
            "arguments": {"title": "Verify Auth Flow", "detail": "Check refresh token"}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let task_id = created_task["task_id"].as_str().unwrap().to_owned();

    let short_id = created_task["short_id"].as_str().unwrap();
    assert_eq!(short_id.len(), 10);
    assert_eq!(created_task["task"]["id"], task_id);
    assert_eq!(created_task["task"]["short_id"], short_id);

    let listed: Value = http
        .post(format!("{}/api/v1/messaging/session-tools/call", s.url))
        .bearer_auth(bot_token)
        .json(&json!({"name":"bot_tasks_list","arguments":{}}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert!(listed["tasks"].as_array().unwrap().iter().any(|task|
        task["id"] == task_id && task["short_id"] == short_id
    ));

    let typo = format!("{}{}", if short_id.starts_with('0') { '1' } else { '0' }, &short_id[1..]);
    for input in [typo.as_str(), short_id] {
        let response = http
            .post(format!("{}/api/v1/messaging/session-tools/call", s.url))
            .bearer_auth(bot_token)
            .json(&json!({"name":"bot_task_update","arguments":{"task_id":input,"detail":"Auth tests"}}))
            .send().await.unwrap();
        if input == typo.as_str() {
            assert_eq!(response.status(), 404);
            let error: Value = response.json().await.unwrap();
            assert!(error["error"].as_str().unwrap().contains(&format!("{short_id} (Verify Auth Flow)")));
        } else {
            let updated: Value = response.error_for_status().unwrap().json().await.unwrap();
            assert_eq!(updated["task_id"], task_id);
            assert_eq!(updated["short_id"], short_id);
        }
    }
    let (status, updated) = tasks(&s, json!({
        "action":"upsert","task":{"id":short_id,"detail":"Auth tests from DSH"}
    })).await;
    assert!(status.is_success(), "{updated}");
    assert_eq!(updated["task"]["id"], task_id);
    assert_eq!(updated["task"]["short_id"], short_id);

    // Reject a stale board ID before invoking any desktop runtime.
    let stale_task = http
        .post(format!("{}/api/v1/messaging/session-tools/call", s.url))
        .bearer_auth(bot_token)
        .json(&json!({
            "name": "kode_sessions_create",
            "arguments": {
                "title": "Stale task worker",
                "task": "Run auth tests",
                "idempotency_key": "idem-missing-task",
                "cwd": workdir_path,
                "task_id": "task-missing",
                "runtime": "dsh"
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(stale_task.status(), 404);
    let error: Value = stale_task.json().await.unwrap();
    assert_eq!(error["error"], "task 'task-missing' not found");

    // Permission ceiling non-escalation: bot ceiling is acceptEdits, so bypassPermissions must be 403.
    let esc = http
        .post(format!("{}/api/v1/messaging/session-tools/call", s.url))
        .bearer_auth(bot_token)
        .json(&json!({
            "name": "kode_sessions_create",
            "arguments": {
                "title": "Auth Token Check",
                "task": "Run auth tests",
                "idempotency_key": "idem-esc",
                "cwd": workdir_path,
                "permission_mode": "bypassPermissions"
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(esc.status(), 403);

    // Spawn worker session in TUI linked to task_id!
    let spawned: Value = http
        .post(format!("{}/api/v1/messaging/session-tools/call", s.url))
        .bearer_auth(bot_token)
        .json(&json!({
            "name": "kode_sessions_create",
            "arguments": {
                "title": "Auth Token Check",
                "task": "Run auth tests and summarize",
                "idempotency_key": "idem-worker-1",
                "cwd": workdir_path,
                "task_id": short_id.to_ascii_lowercase(),
                "runtime": "tui"
            }
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(spawned["created"], true, "{spawned}");
    assert_eq!(spawned["runtime"], "tui", "{spawned}");
    assert_eq!(spawned["task_id"], task_id);
    assert_eq!(spawned["short_id"], short_id);

    // Idempotent retry returns the exact same session; mismatched parameters return 409 CONFLICT.
    let retry: Value = http
        .post(format!("{}/api/v1/messaging/session-tools/call", s.url))
        .bearer_auth(bot_token)
        .json(&json!({
            "name": "kode_sessions_create",
            "arguments": {
                "title": "Auth Token Check",
                "task": "Run auth tests and summarize",
                "idempotency_key": "idem-worker-1",
                "cwd": workdir_path,
                "task_id": task_id,
                "runtime": "tui"
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(retry["target"], spawned["target"]);
    let conflict = http
        .post(format!("{}/api/v1/messaging/session-tools/call", s.url))
        .bearer_auth(bot_token)
        .json(&json!({
            "name": "kode_sessions_create",
            "arguments": {
                "title": "Different Subtask Title",
                "task": "Run auth tests and summarize",
                "idempotency_key": "idem-worker-1",
                "cwd": workdir_path,
                "runtime": "tui"
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(conflict.status(), 409);

    // Worker finishes turn -> post_to_main resolves the live GUI session across the DSH<->GUI alias bridge!
    publish_as(
        &s.ctx,
        "gui:1:1",
        "claude",
        "idle",
        json!([
            {"key":"wk1","kind":"session.status","payload":{"status":"busy"}},
            {"key":"wk2","kind":"message","payload":{"id":"wk2","role":"assistant","text":"Auth refresh token verified."}},
            {"key":"wk3","kind":"session.status","payload":{"status":"idle"}},
        ]),
    );
    let delivered = inputs_containing(&recorded, "【任务 · Verify Auth Flow】").await;
    assert!(delivered.contains("Auth refresh token verified."), "{delivered}");
}


#[tokio::test]
async fn worktree_tools_list_show_set_and_cleanup_through_session_tools() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let http = reqwest::Client::new();
    let work = tempfile::tempdir().unwrap();
    let work_path = kode_core::pty::simplify_windows_path(&work.path().canonicalize().unwrap());
    let repo = work_path.join("app");
    std::fs::create_dir_all(&repo).unwrap();
    git_in(&repo, &["init", "-q", "-b", "main"]);
    std::fs::create_dir_all(work_path.join("hooks")).unwrap();
    for (name, value) in [("user.name", "Kode Test"), ("user.email", "kode@example.com"), ("commit.gpgsign", "false"), ("core.autocrlf", "false"), ("core.hooksPath", work_path.join("hooks").to_str().unwrap())] {
        git_in(&repo, &["config", name, value]);
    }
    std::fs::write(repo.join("README.md"), "hello\n").unwrap();
    git_in(&repo, &["add", "-A"]);
    git_in(&repo, &["commit", "-q", "-m", "initial"]);
    let managed = work_path.join("managed");
    crate::messaging::integrations::change(&s.hub, crate::messaging::integrations::Change { worktree_root_dir: Some(managed.to_string_lossy().into()), ..Default::default() }).unwrap();

    let published: Value = http.post(format!("{}/api/v1/messaging/runtime/publish", s.url)).bearer_auth(ADMIN)
        .json(&json!({"runtime":"gui","boot_id":BOOT,"sessions":[{"session_id":"gui:main","dto":{"title":"Lead","backend_key":"claude","status":"idle","cwd":repo},"events":[]}]}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let main = published["sessions"][0]["id"].as_u64().unwrap();
    let credential: Value = http.post(format!("{}/api/v1/messaging/native/{main}/credential", s.url)).bearer_auth(ADMIN).send().await.unwrap().json().await.unwrap();
    let token = credential["token"].as_str().unwrap().to_owned();
    let catalog: Value = http.get(format!("{}/api/v1/messaging/session-tools", s.url)).bearer_auth(&token).send().await.unwrap().json().await.unwrap();
    let names: Vec<&str> = catalog["tools"].as_array().unwrap().iter().filter_map(|t| t["name"].as_str()).collect();
    for tool in ["kode_worktrees_list", "kode_worktree_show", "kode_worktree_set", "kode_worktree_cleanup"] {
        assert!(names.contains(&tool), "{tool} missing from {names:?}");
    }
    let call = |name: &'static str, arguments: Value| {
        let http = http.clone(); let url = s.url.clone(); let token = token.clone();
        async move {
            http.post(format!("{url}/api/v1/messaging/session-tools/call")).bearer_auth(&token)
                .json(&json!({"name": name, "arguments": arguments})).send().await.unwrap()
        }
    };

    let created: Value = http.post(format!("{}/api/v1/messaging/worktrees/create", s.url)).bearer_auth(ADMIN)
        .json(&json!({"repo_path": repo, "branch": "feat/tools", "source": "desktop"}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let path = created["path"].as_str().unwrap().to_owned();
    let listed: Value = call("kode_worktrees_list", json!({})).await.error_for_status().unwrap().json().await.unwrap();
    assert!(listed["worktrees"].as_array().unwrap().iter().any(|w| w["path"] == path.as_str()), "{listed}");
    let shown: Value = call("kode_worktree_show", json!({"worktree": path})).await.error_for_status().unwrap().json().await.unwrap();
    assert_eq!(shown["worktree"]["lifecycle"], "clean", "{shown}");
    assert_eq!(shown["worktree"]["source"], "desktop");
    let written: Value = call("kode_worktree_set", json!({"worktree": path, "comment": "stage one landed", "status": "in_progress"})).await.error_for_status().unwrap().json().await.unwrap();
    assert_eq!(written["worktree"]["comment"], "stage one landed");
    assert_eq!(call("kode_worktree_cleanup", json!({"confirm_discard": true})).await.status(), reqwest::StatusCode::BAD_REQUEST);
    let removed: Value = call("kode_worktree_cleanup", json!({"worktree": path})).await.error_for_status().unwrap().json().await.unwrap();
    assert_eq!(removed["removed"][0]["path"], path.as_str(), "{removed}");
}

#[test]
fn retention_missed_only_fires_below_the_retained_floor() {
    assert!(super::retention_missed(0, 10).is_none());
    assert!(super::retention_missed(9, 10).is_none());
    assert!(super::retention_missed(9, 0).is_none());
    let missed = super::retention_missed(2, 10).unwrap();
    assert_eq!(missed.snapshot_seq, 9);
    assert_eq!(missed.missed_count, 7);
    assert_eq!(missed.reason, "retention_pruned");
}

#[tokio::test]
async fn sse_stream_notifies_a_pruned_cursor_with_stream_missed() {
    let s = server().await;
    let token = grant(&s, "demo", &["events.subscribe", "sessions.read"]).await;
    for i in 1..=5 {
        s.hub.ext.store.append(0, "message", &json!({"i": i})).unwrap();
    }
    // Simulate retention pruning: seq 1..3 no longer exist.
    s.hub.ext.store.prune_before(3).unwrap();
    assert_eq!(s.hub.ext.store.min_retained_seq(), 4);

    let mut stream = reqwest::Client::new()
        .get(format!("{}/api/ext/v1/events/stream?after=1&owner=any", s.url))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let mut frames = vec![];
    let mut text = String::new();
    let read = async {
        while let Some(chunk) = stream.chunk().await.unwrap() {
            text.push_str(&String::from_utf8_lossy(&chunk));
            while let Some(end) = text.find("\n\n") {
                let frame: String = text.drain(..end + 2).collect();
                if let Some(data) = frame.lines().find_map(|l| l.strip_prefix("data: ")) {
                    let event = frame
                        .lines()
                        .find_map(|l| l.strip_prefix("event: "))
                        .unwrap_or("")
                        .to_string();
                    frames.push((event, serde_json::from_str::<Value>(data).unwrap()));
                }
            }
            if frames.len() >= 3 {
                break;
            }
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(10), read)
        .await
        .expect("pruned cursor must receive stream.missed then retained events");
    assert_eq!(frames[0].0, kode_protocol::STREAM_MISSED_EVENT);
    assert_eq!(frames[0].1["snapshot_seq"], 3);
    assert_eq!(frames[0].1["missed_count"], 2);
    assert_eq!(frames[0].1["reason"], "retention_pruned");
    assert_eq!(frames[1].0, "message");
    assert_eq!(frames[1].1["seq"], 4);
    assert_eq!(frames[2].1["seq"], 5);
}

/// Reads complete SSE frames, keeping the `event:`/`id:` lines alongside `data`.
async fn sse_frames(stream: &mut reqwest::Response, text: &mut String, want: usize) -> Vec<(String, Option<u64>, Value)> {
    let mut frames = vec![];
    let read = async {
        while frames.len() < want {
            let Some(chunk) = stream.chunk().await.unwrap() else { break };
            text.push_str(&String::from_utf8_lossy(&chunk));
            while let Some(end) = text.find("\n\n") {
                let frame: String = text.drain(..end + 2).collect();
                if let Some(data) = frame.lines().find_map(|l| l.strip_prefix("data: ")) {
                    let event = frame.lines().find_map(|l| l.strip_prefix("event: ")).unwrap_or("").to_owned();
                    let id = frame.lines().find_map(|l| l.strip_prefix("id: ")).and_then(|v| v.parse().ok());
                    frames.push((event, id, serde_json::from_str(data).unwrap()));
                }
            }
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(10), read)
        .await
        .expect("SSE frames arrived");
    frames
}

#[tokio::test]
async fn ui_feed_business_frames_carry_seq_ts_id_and_event() {
    let s = server().await;
    s.hub.ext.ui.set_heartbeat_interval(std::time::Duration::from_secs(60));
    let client = reqwest::Client::new();
    let token = grant(&s, "team", &["ui.notify"]).await;
    let mut stream = client
        .get(format!("{}/api/v1/messaging/extensions/ui/stream", s.url))
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    client
        .post(format!("{}/api/ext/v1/ui/notify", s.url))
        .bearer_auth(&token)
        .json(&json!({"title":"@you","body":"please review","panel":"team"}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let mut text = String::new();
    let frames = sse_frames(&mut stream, &mut text, 2).await;
    assert_eq!(frames[0].0, "bot-notifications-snapshot");
    let (event, id, data) = &frames[1];
    assert_eq!(event, "notify");
    assert_eq!(data["type"], "notify", "legacy data JSON shape is preserved");
    assert_eq!(data["title"], "@you");
    assert_eq!(data["panel"], "team");
    assert_eq!(data["extension"], "team");
    assert!(data["seq"].as_u64().unwrap() > 0);
    assert!(data["ts"].as_u64().unwrap() > 0);
    assert_eq!(*id, data["seq"].as_u64());
}

#[tokio::test]
async fn ui_stream_reports_broadcast_lag_with_stream_missed_and_snapshot() {
    let s = server().await;
    s.hub.ext.ui.set_heartbeat_interval(std::time::Duration::from_millis(50));
    let client = reqwest::Client::new();
    let token = grant(&s, "team", &["ui.notify"]).await;
    client
        .post(format!("{}/api/ext/v1/ui/badge", s.url))
        .bearer_auth(&token)
        .json(&json!({"panel":"team","count":3}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let mut stream = client
        .get(format!("{}/api/v1/messaging/extensions/ui/stream", s.url))
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    // Let the SSE handler subscribe before flooding the 64-slot ring without reading.
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    for i in 0..(64 * 3) {
        s.hub.ext.ui.send(json!({"type":"notify","extension":"team","title":format!("n{i}"),"body":"","severity":"info","panel":null}));
    }
    let mut text = String::new();
    // Short-interval heartbeats may arrive before the lag notice; collect past them.
    let frames = sse_frames(&mut stream, &mut text, 8).await;
    assert_eq!(frames[0].0, "badge", "replay comes first with an event/id");
    assert_eq!(frames[0].2, json!({"type":"badge","extension":"team","panel":"team","count":3}));
    assert_eq!(frames[0].1, Some(1), "replay id is the snapshot watermark");
    let missed = frames.iter().find(|f| f.0 == kode_protocol::STREAM_MISSED_EVENT)
        .unwrap_or_else(|| panic!("stream.missed among {frames:?}"));
    assert_eq!(missed.2["reason"], "broadcast_lagged");
    assert!(missed.2["missed_count"].as_u64().unwrap() > 0);
    let snapshot_seq = missed.2["snapshot_seq"].as_u64().unwrap();
    assert_eq!(snapshot_seq, 1 + 64 * 3);
    assert_eq!(missed.1, Some(snapshot_seq));
    assert_eq!(missed.2["snapshot"]["badges"], json!([{"type":"badge","extension":"team","panel":"team","count":3}]));
    assert_eq!(missed.2["snapshot"]["notification_unread"], json!({}));
    // Late business frames at or below the snapshot floor are filtered out.
    let more = sse_frames(&mut stream, &mut text, 4).await;
    assert!(more.iter().all(|f| f.0 != "notify" || f.2["seq"].as_u64().unwrap() > snapshot_seq), "{more:?}");
    assert!(more.iter().any(|f| f.0 == kode_protocol::STREAM_HEARTBEAT_EVENT), "heartbeat keeps the stream alive: {more:?}");
}

#[tokio::test]
async fn ui_stream_emits_periodic_stream_heartbeat() {
    let s = server().await;
    s.hub.ext.ui.set_heartbeat_interval(std::time::Duration::from_millis(50));
    let mut stream = reqwest::Client::new()
        .get(format!("{}/api/v1/messaging/extensions/ui/stream", s.url))
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let mut text = String::new();
    let frames = sse_frames(&mut stream, &mut text, 3).await;
    assert_eq!(frames[0].0, "bot-notifications-snapshot");
    for (event, id, data) in frames.into_iter().skip(1) {
        assert_eq!(event, kode_protocol::STREAM_HEARTBEAT_EVENT);
        assert!(data["seq"].is_u64());
        assert!(data["ts"].as_u64().unwrap() > 0);
        assert_eq!(id, data["seq"].as_u64());
    }
}

#[tokio::test]
async fn event_ingress_responses_carry_seq_and_ts() {
    let s = server().await;
    let client = reqwest::Client::new();
    let posted: Value = client
        .post(format!("{}/api/v1/messaging/workbench/events", s.url))
        .bearer_auth(ADMIN)
        .json(&json!({"topic":"wecom/message","payload":{"text":"hi"}}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(posted["topic"], "wecom/message");
    let seq = posted["seq"].as_u64().expect("workbench ingress seq");
    assert!(seq > 0);
    assert!(posted["ts"].as_u64().unwrap() > 0);
    let rows = s.hub.ext.store.events(seq - 1, None, None, 1).unwrap();
    assert_eq!(rows[0].seq, seq);
    assert_eq!(rows[0].kind, "wecom/message");
    assert_eq!(rows[0].ts, posted["ts"].as_u64().unwrap());

    let team = grant(&s, "team", &["events.publish"]).await;
    let own: Value = client
        .post(format!("{}/api/ext/v1/events/publish", s.url))
        .bearer_auth(&team)
        .json(&json!({"name":"mention","payload":{}}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(own["topic"], "team/mention");
    assert!(own["seq"].as_u64().unwrap() > seq);
    assert!(own["ts"].as_u64().unwrap() > 0);
}

#[tokio::test]
async fn workbench_watches_view_reports_protocol_and_event_cursor() {
    let s = server().await;
    let before = s.hub.ext.store.latest_seq();
    let view: Value = reqwest::Client::new()
        .get(format!("{}/api/v1/messaging/workbench/watches", s.url))
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let after = s.hub.ext.store.latest_seq();
    assert_eq!(view["protocol"], kode_protocol::PROTOCOL_NAME);
    let cursor = view["event_cursor"].as_u64().expect("event_cursor");
    assert!(cursor >= before && cursor <= after, "cursor {cursor} in [{before}, {after}]");
    for legacy in ["revision", "watches", "runs", "tasks", "unseen", "topics"] {
        assert!(view.get(legacy).is_some(), "{legacy} stays in the view");
    }
}

#[tokio::test]
async fn board_changes_emit_bot_board_updated_on_the_bus() {
    let s = server().await;
    let mut bus = s.ctx.bus.subscribe();
    let kit = bots(&s, json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude"}})).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    let cursor = s.hub.ext.store.latest_seq();
    let (status, body) = tasks(&s, json!({"action":"upsert","task":{"bot":kit_id,"title":"Check the build"}})).await;
    assert!(status.is_success(), "{body}");
    let event = loop {
        let received = tokio::time::timeout(std::time::Duration::from_secs(5), bus.recv())
            .await
            .expect("bot.board.updated emitted")
            .unwrap();
        if received.r#type == "bot.board.updated" {
            break received;
        }
    };
    assert_eq!(event.session_id, 0);
    assert!(event.seq.is_some(), "a semantic bus event carries a seq");
    assert!(event.payload["revision"].as_u64().unwrap() >= 1);
    let reported = event.payload["event_cursor"].as_u64().expect("event_cursor");
    assert!(reported >= cursor && reported <= s.hub.ext.store.latest_seq(), "{reported}");
}

#[tokio::test]
async fn unified_task_payload_keeps_remote_node_trace_and_dag_state() {
    let s = server().await;
    let kit = bots(&s, json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude"}})).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();

    let (status, first) = tasks(&s, json!({"action":"upsert","task":{"bot":kit_id,"title":"Prepare node"}})).await;
    assert!(status.is_success(), "{first}");
    let a = first["task"].clone();
    let a_id = a["id"].as_str().unwrap().to_owned();
    let trace = a["payload"]["trace_id"].as_str().unwrap().to_owned();
    assert!(trace.starts_with("trace-"), "{a}");

    // A remote session ref lives in the payload only: no SQLite migration,
    // no local runtime resolution.
    let (status, second) = tasks(&s, json!({
        "action": "upsert",
        "task": {
            "bot": kit_id, "title": "Run on dev-box",
            "depends_on": [a["short_id"]],
            "trace_id": trace, "parent_task_id": a["short_id"],
            "session": {"runtime": "gui", "session_id": "42", "node_id": "dev-box"}
        }
    })).await;
    assert!(status.is_success(), "{second}");
    let b = second["task"].clone();
    let b_id = b["id"].as_str().unwrap().to_owned();
    assert_eq!(b["payload"]["session_node_id"], "dev-box");
    assert_eq!(b["payload"]["trace_id"], trace);
    assert_eq!(b["payload"]["parent_task_id"], a_id);
    assert_eq!(b["payload"]["depends_on"], json!([a_id]));
    assert_eq!(b["payload"]["dispatch"]["state"], "blocked", "{b}");
    assert!(b["session_id"].is_null(), "a remote session is not resolved locally: {b}");

    for id in ["ZZZZZZZZZZ", "task-00000000000000000000000000000000"] {
        let (status, _) = tasks(&s, json!({
            "action":"upsert","task":{"id":b_id,"depends_on":[id]}
        })).await;
        assert_eq!(status, 404);
    }
    let (status, _) = tasks(&s, json!({
        "action":"upsert","task":{"id":b_id,"parent_task_id":"ZZZZZZZZZZ"}
    })).await;
    assert_eq!(status, 404);
    // Self edges are rejected before they reach the scheduler.
    let (status, _) = tasks(&s, json!({"action":"upsert","task":{"id":a_id,"depends_on":[a_id]}})).await;
    assert_eq!(status, 400);

    let (_, done) = tasks(&s, json!({"action":"upsert","task":{"id":a_id,"status":"done"}})).await;
    assert_eq!(done["task"]["status"], "done");
    let (status, unblocked) = tasks(&s, json!({"action":"upsert","task":{"id":b_id,"detail":"ready"}})).await;
    assert!(status.is_success(), "{unblocked}");
    assert_eq!(unblocked["task"]["payload"]["dispatch"]["state"], "immediate", "{unblocked}");
    // Plain payload updates must not erase orchestration state.
    assert_eq!(unblocked["task"]["payload"]["session_node_id"], "dev-box");
    assert_eq!(unblocked["task"]["payload"]["trace_id"], trace);
    let (status, deleted) = tasks(&s, json!({
        "action":"delete","id": b["short_id"]
    })).await;
    assert!(status.is_success(), "{deleted}");
    assert_eq!(deleted["deleted"], b_id);
}

#[tokio::test]
async fn step_up_approval_releases_exactly_the_recorded_action() {
    let s = server().await;
    let kit = bots(&s, json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude"}})).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    let pending = json!({"op":"kode_handoff","node_id":"dev-box","workspace":"/srv/kode","request":{"brief":"continue"}});
    let (status, body) = tasks(&s, json!({
        "action": "upsert",
        "task": {"bot":kit_id,"kind":"plan","title":"需要二次确认","status":"needs_user",
                 "payload":{"pending_action":pending,"step_up":"palmx"}}
    })).await;
    assert!(status.is_success(), "{body}");
    let id = body["task"]["id"].as_str().unwrap().to_owned();
    let (status, approved) = tasks(&s, json!({"action":"approve","id":id})).await;
    assert!(status.is_success(), "{approved}");
    assert_eq!(approved["task"]["payload"]["pending_action"]["approved"], true);
    assert_eq!(approved["task"]["payload"]["pending_action"]["op"], "kode_handoff");

    let (_, body) = tasks(&s, json!({
        "action":"upsert",
        "task":{"bot":kit_id,"kind":"plan","title":"拒绝一次","status":"needs_user",
                "payload":{"pending_action":pending}}
    })).await;
    let id = body["task"]["id"].as_str().unwrap().to_owned();
    let (_, rejected) = tasks(&s, json!({"action":"reject","id":id,"note":"先不动"})).await;
    assert_eq!(rejected["task"]["payload"]["pending_action"]["approved"], false);
}

#[tokio::test]
async fn dsh_create_reserves_identity_without_blocking_and_closes_partial_session() {
    let s = unstarted_server().await;
    s.hub.store.register(crate::messaging::model::RegisterRequest {
        session_id: "session-caller".into(), title: "Parent".into(),
        runtime: "dsh".into(), owner_token: None,
    }).unwrap();
    let cwd = tempfile::tempdir().unwrap();
    git_in(cwd.path(), &["init", "-q", "-b", "main"]);
    git_in(cwd.path(), &["-c", "user.name=Kode Test", "-c", "user.email=kode@example.com",
        "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "initial"]);
    let managed = tempfile::tempdir().unwrap();
    crate::messaging::integrations::change(&s.hub, crate::messaging::integrations::Change {
        worktree_root_dir: Some(managed.path().to_string_lossy().into()), ..Default::default()
    }).unwrap();
    publish_runtime(&s, "dsh", "fixture", json!({"title":"Fixture","status":"idle","cwd":cwd.path()}), json!([])).await;
    let http = reqwest::Client::new();
    let call = |key: &str| http.post(format!("{}/api/v1/messaging/session-tools/call", s.url))
        .bearer_auth(ADMIN).json(&json!({"caller_session":"session-caller","name":"kode_sessions_create",
            "arguments":{"title":"Fix-Startup","task":"Inspect","runtime":"dsh","agent":"claude",
                "cwd":cwd.path(),"idempotency_key":key,"worktree":key == "dsh-async"}}));
    let response: Value = tokio::time::timeout(std::time::Duration::from_secs(90), call("dsh-async").send())
        .await.unwrap().unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(response["status"], "starting", "{response}");
    let batch = s.ctx.runtimes.claim_wait("dsh", BOOT, std::time::Duration::from_secs(3)).await.unwrap();
    let command = &batch["commands"][0];
    let id = command["id"].as_str().unwrap();
    assert_eq!(response["target"]["session_id"], format!("mobile-{}", super::store::digest(id)));
    let retry: Value = call("dsh-async").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(retry, response);
    let other: Value = tokio::time::timeout(std::time::Duration::from_secs(3), call("other").send())
        .await.unwrap().unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(other["status"], "starting");
    assert_ne!(other["target"], response["target"]);
    s.ctx.runtimes.settle("dsh", BOOT, id, json!({"value":{
        "runtime_session_id":response["target"]["session_id"],"id":0,
    }})).unwrap();
    let cleanup = loop {
        let batch = s.ctx.runtimes.claim_wait("dsh", BOOT, std::time::Duration::from_secs(3)).await.unwrap();
        let commands = batch["commands"].as_array().unwrap();
        assert!(!commands.is_empty());
        if let Some(command) = commands.iter().find(|command| command["kind"] == "delete") {
            break command.clone();
        }
    };
    assert_eq!(cleanup["session_id"], response["target"]["session_id"]);
    let path = std::path::Path::new(response["worktree"]["path"].as_str().unwrap());
    assert!(path.exists(), "worktree must survive until Host confirms closure");
    s.ctx.runtimes.settle("dsh", BOOT, cleanup["id"].as_str().unwrap(), json!({"value":{"accepted":true}})).unwrap();
    let failed = tokio::time::timeout(std::time::Duration::from_secs(90), async {
        loop {
            let retry: Value = call("dsh-async").send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
            if retry["status"] == "failed" { break retry; }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    assert_eq!(failed["target"], response["target"]);
    assert!(!path.exists());
    assert!(failed["last_turn_error"].as_str().unwrap().contains("Incomplete dsh creation receipt"));
    messages_to(&s, "session-caller", "startup failure", |m|
        m.content.contains("Incomplete dsh creation receipt")).await;
}

/// dsh's own `kode_sessions_create` writes the relation through the link
/// action. No registration of the child is needed, retries are idempotent and
/// the board task's subtask link upgrades it without creating a second row.
#[tokio::test]
async fn dsh_created_children_are_linked_in_the_shared_store() {
    let s = server().await;
    let http = reqwest::Client::new();
    let url = format!("{}/api/v1/messaging/session-tools/call", s.url);
    let call = |arguments: Value| json!({
        "caller_session": "session-caller",
        "name": "kode_sessions_link",
        "arguments": arguments,
    });
    let helper_args = json!({"node_id":"ext-test","session_id":"session-helper","title":"Feat-Helper","agent":"Worker","model":"fixture-model"});
    let link: Value = http.post(&url).bearer_auth(ADMIN)
        .json(&call(helper_args.clone()))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(link["kind"], "helper");
    assert_eq!(link["parent"], "session-caller");
    let tree = s.hub.store.document(crate::messaging::session_tree::DOCUMENT).unwrap();
    assert_eq!(tree["value"]["links"]["session-helper"]["kind"], "helper", "{tree}");
    assert_eq!(tree["value"]["links"]["session-helper"]["parent"], "session-caller", "{tree}");
    assert_eq!(tree["value"]["links"]["session-helper"]["child_node_id"], Value::Null, "local children need no node id");
    assert_eq!(tree["value"]["links"]["session-helper"]["agent"], "Worker");
    assert_eq!(tree["value"]["links"]["session-helper"]["model"], "fixture-model");
    let again: Value = http.post(&url).bearer_auth(ADMIN)
        .json(&call(helper_args))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(again["revision"], tree["revision"], "a retried link writes nothing");

    // The remote shape is accepted without needing the session to exist.
    let remote: Value = http.post(&url).bearer_auth(ADMIN)
        .json(&call(json!({"node_id":"node-b","session_id":"session-remote","title":"Feat-Remote"})))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(remote["child"], "node-b:session-remote");
    assert_eq!(s.hub.store.document(crate::messaging::session_tree::DOCUMENT).unwrap()["value"]["links"]["node-b:session-remote"]["child_node_id"], "node-b");

    // A board task upgrades the same child to a subtask of the bot's main session.
    let bots = s.hub.store.document("bots").unwrap();
    s.hub.store.save_document("bots", bots["revision"].as_u64().unwrap(), json!({
        "bots": [{"id":"bot_pm","name":"PM","backend_key":"tclaude","main_session":{"runtime":"dsh","session_id":"session-bot-main"}}],
    })).unwrap();
    let subtask: Value = http.post(&url).bearer_auth(ADMIN)
        .json(&call(json!({"node_id":"ext-test","session_id":"session-subtask","title":"Feat-Task","kind":"subtask"})))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(subtask["kind"], "subtask");
    let task = serde_json::from_value(json!({
        "bot":"bot_pm","title":"Feat-Task","session":{"runtime":"dsh","session_id":"session-subtask"}
    })).unwrap();
    assert!(super::tasks::apply_change(&s.hub, super::tasks::Change::Upsert { task }).is_ok());
    let tree = s.hub.store.document(crate::messaging::session_tree::DOCUMENT).unwrap();
    assert_eq!(tree["value"]["links"]["session-subtask"]["kind"], "subtask", "{tree}");
    assert_eq!(tree["value"]["links"]["session-subtask"]["parent"], "session-bot-main", "{tree}");
    assert_eq!(tree["value"]["links"].as_object().unwrap().len(), 3, "one row per child: {tree}");
}

/// An archived/released session's process exit is housekeeping. The `关注`
/// watch on `session.exited` must stay quiet for it, but still fire for a
/// genuine user/CLI exit.
#[tokio::test]
async fn lifecycle_exits_do_not_notify_watches_but_real_exits_do() {
    let s = server().await;
    let work = tempfile::tempdir().unwrap();
    let kit = legacy_bot(&s, json!({"name":"Kit","backend_key":"claude","permission_ceiling":"default"}), work.path()).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    watches(&s, json!({"action":"upsert","bot":kit_id,"spec":{"name":"Endings","on":{"topic":"session.exited"},"do":"Report the ending.","policy":{"coalesce_secs":0,"notify":"never"}}})).await;
    let id = 7u64;
    // `release_processes` → delete_session_with_reason emits this on the bus,
    // then the GUI publishes the exited DTO as `session.updated`.
    s.ctx.bus.emit(crate::EventEnvelope::new(id, "session.exited",
        json!({"exit_code":null,"reason":"lifecycle"})));
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    s.ctx.bus.emit(crate::EventEnvelope::new(id, "session.updated", json!({"status":"exited"})));
    tokio::time::sleep(std::time::Duration::from_millis(700)).await;
    let quiet: Value = reqwest::Client::new()
        .get(format!("{}/api/v1/messaging/workbench/watches", s.url)).bearer_auth(ADMIN)
        .send().await.unwrap().json().await.unwrap();
    assert!(quiet["runs"].as_array().unwrap().is_empty(), "a lifecycle release must not notify: {quiet}");
    let events = s.hub.ext.store.events(0, None, None, 100).unwrap();
    assert!(!events.iter().any(|e| e.kind == "session.exited"), "no exit event is derived: {events:?}");

    s.hub.ext.append(id, "session.exited", json!({"title":"Commit Code","cwd":"/w"})).unwrap();
    let view = until(&s, "the real exit to wake the watch", |v| {
        v["runs"].as_array().unwrap().iter().any(|r| r["trigger"]["events"].as_array().unwrap().iter()
            .any(|e| e["topic"] == "session.exited"))
    }).await;
    assert_eq!(view["runs"].as_array().unwrap().len(), 1, "{view}");
    assert!(view["runs"][0]["trigger"]["events"].as_array().unwrap().iter()
        .any(|e| e["summary"].as_str().unwrap_or_default().contains("会话「Commit Code」结束了")), "{view}");
}

/// Like `publish_as`, but through the real API so GUI sessions become
/// registered messaging principals (the path a real GUI publish takes).
async fn publish_runtime(s: &Server, runtime: &str, native: &str, dto: Value, events: Value) -> Value {
    reqwest::Client::new()
        .post(format!("{}/api/v1/messaging/runtime/publish", s.url))
        .bearer_auth(ADMIN)
        .json(&json!({"runtime":runtime,"boot_id":BOOT,"sessions":[{"session_id":native,"dto":dto,"events":events}]}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap()
}

fn own_report(s: &Server, source: &str, target: &str, key: &str, text: &str) {
    use crate::messaging::model::{Address, SendRequest};
    s.hub.send(source, SendRequest {
        relation: None,
        source: Some(source.into()),
        target: Address { node_id: s.hub.node_id().into(), session_id: target.into() },
        content: text.into(),
        title: Some("回复：子任务".into()),
        idempotency_key: key.into(),
        in_reply_to: None,
        interrupt: false,
        ttl_seconds: 600,
    }).unwrap();
}

fn notice_count(s: &Server, key: &str) -> usize {
    s.hub.store.messages().unwrap().iter().filter(|m| m.idempotency_key == key).count()
}

#[tokio::test]
async fn a_child_that_reported_itself_does_not_get_a_task_completion_notice() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let work = tempfile::tempdir().unwrap();
    let kit = legacy_bot(&s, json!({"name":"Kit","backend_key":"claude"}), work.path()).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    let main = publish_runtime(&s, "gui", "gui:main", json!({"title":"Kit","backend_key":"claude","status":"idle","cwd":work.path()}), json!([])).await;
    let main_principal = format!("kode:runtime:gui:{}", main["sessions"][0]["id"].as_u64().unwrap());
    bots(&s, json!({"action":"set_main_session","id":kit_id,"session":{"runtime":"gui","session_id":"gui:main"}})).await;
    let worker = publish_runtime(&s, "gui", "gui:worker", json!({"title":"Fixture","backend_key":"claude","status":"idle","cwd":work.path()}), json!([])).await;
    let worker_principal = format!("kode:runtime:gui:{}", worker["sessions"][0]["id"].as_u64().unwrap());
    let (status, body) = tasks(&s, json!({"action":"upsert","task":{"bot":kit_id,"title":"Fix docs","session":{"runtime":"gui","session_id":"gui:worker"}}})).await;
    assert!(status.is_success(), "{body}");
    let task_id = body["task"]["id"].as_str().unwrap().to_owned();

    // A real `kode_sessions_send` during the turn, after it started.
    publish_as(&s.ctx, "gui:worker", "claude", "busy", json!([
        {"key":"d1","kind":"session.status","payload":{"status":"busy"}},
    ]));
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    own_report(&s, &worker_principal, &main_principal, "worker-own-report", "状态：完成，文档已升级到 v1.5.0。");
    publish_as(&s.ctx, "gui:worker", "claude", "idle", json!([
        {"key":"d2","kind":"message","payload":{"id":"d2","role":"assistant","text":"Docs updated."}},
        {"key":"d3","kind":"session.status","payload":{"status":"idle"}},
    ]));
    tokio::time::sleep(std::time::Duration::from_millis(2600)).await;
    assert!(!recorded.lock().inputs.iter().any(|t| t.contains("【任务 · Fix docs】")), "the board echoed a report the child already sent: {:?}", recorded.lock().inputs);
    assert_eq!(notice_count(&s, &format!("task.{task_id}.session.turn_completed.d1")), 0);

    // Questions and exits are never suppressed.
    publish_as(&s.ctx, "gui:worker", "claude", "idle", json!([
        {"key":"d4","kind":"ask_user_question","payload":{"question":"Which version?"}},
    ]));
    let asked = inputs_containing(&recorded, "在等人处理").await;
    assert!(asked.contains("Which version?"), "{asked}");
    let (_, view) = tasks(&s, json!({"action":"upsert","task":{"id":task_id,"status":"waiting"}})).await;
    assert_eq!(view["task"]["status"], "waiting");
    publish_as(&s.ctx, "gui:worker", "claude", "exited", json!([
        {"key":"d5","kind":"session.status","payload":{"status":"exited"}},
    ]));
    let exited = inputs_containing(&recorded, "已经结束").await;
    assert!(exited.contains("【任务 · Fix docs】") && exited.contains("已经结束"), "{exited}");
}

#[tokio::test]
async fn a_task_completion_is_deduplicated_per_turn_even_while_waiting() {
    let s = server().await;
    let work = tempfile::tempdir().unwrap();
    let kit = legacy_bot(&s, json!({"name":"Kit","backend_key":"claude"}), work.path()).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    let main = publish_runtime(&s, "gui", "gui:main", json!({"title":"Kit","backend_key":"claude","status":"idle","cwd":work.path()}), json!([])).await;
    let _ = format!("kode:runtime:gui:{}", main["sessions"][0]["id"].as_u64().unwrap());
    bots(&s, json!({"action":"set_main_session","id":kit_id,"session":{"runtime":"gui","session_id":"gui:main"}})).await;
    let worker = publish_runtime(&s, "gui", "gui:worker", json!({"title":"Fixture","backend_key":"claude","status":"idle","cwd":work.path()}), json!([])).await;
    let worker_id = worker["sessions"][0]["id"].as_u64().unwrap();
    let (_, body) = tasks(&s, json!({"action":"upsert","task":{"bot":kit_id,"title":"Fix docs","session":{"runtime":"gui","session_id":"gui:worker"}}})).await;
    let task_id = body["task"]["id"].as_str().unwrap().to_owned();

    let first = crate::now_ms();
    let second = first + 60_000;
    let done = |turn: u64| json!({"outcome":"idle","turn_id":format!("{worker_id}:{turn}"),"final_message":{"text":"Done."}});
    let key1 = format!("task.{task_id}.session.turn_completed.{worker_id}:{first}");
    super::tasks::observe(&s.hub, worker_id, "session.turn_completed", &done(first), 41);
    assert_eq!(notice_count(&s, &key1), 1, "the first turn posts one stable-key notice");
    super::tasks::observe(&s.hub, worker_id, "session.turn_completed", &done(first), 41);
    assert_eq!(notice_count(&s, &key1), 1, "replaying the same turn does not post again");

    // A waiting task can still be resumed: a new turn is new information.
    let mut task = s.hub.ext.store.task(&task_id).unwrap().unwrap();
    task.status = "waiting".into();
    s.hub.ext.store.save_task(&task).unwrap();
    let key2 = format!("task.{task_id}.session.turn_completed.{worker_id}:{second}");
    super::tasks::observe(&s.hub, worker_id, "session.turn_completed", &done(second), 42);
    assert_eq!(notice_count(&s, &key2), 1, "a resumed waiting task reports its new turn");
    let turn = format!("{worker_id}:{}", second + 1);
    let error = json!({"outcome":"error","turn_id":turn,"error":"working directory unavailable"});
    super::tasks::observe(&s.hub, worker_id, "session.turn_completed", &error, 43);
    super::tasks::observe(&s.hub, worker_id, "session.turn_completed", &error, 43);
    let task = s.hub.ext.store.task(&task_id).unwrap().unwrap();
    assert_eq!(task.status, "waiting");
    assert!(task.reason.contains("working directory unavailable"));
    assert_eq!(notice_count(&s, &format!("task.{task_id}.session.turn_completed.{turn}")), 1);
}

#[tokio::test]
async fn a_delegated_worktree_reminder_goes_to_the_parent_not_the_child() {
    let s = server().await;
    let recorded = Arc::new(Mutex::new(Recorded::default()));
    let _host = host(s.ctx.clone(), recorded.clone());
    let http = reqwest::Client::new();
    let work = tempfile::tempdir().unwrap();
    let work_path = kode_core::pty::simplify_windows_path(&work.path().canonicalize().unwrap());
    let repo = work_path.join("app");
    std::fs::create_dir_all(&repo).unwrap();
    git_in(&repo, &["init", "-q", "-b", "main"]);
    std::fs::create_dir_all(work_path.join("hooks")).unwrap();
    for (name, value) in [("user.name", "Kode Test"), ("user.email", "kode@example.com"), ("commit.gpgsign", "false"), ("core.autocrlf", "false"), ("core.hooksPath", work_path.join("hooks").to_str().unwrap())] {
        git_in(&repo, &["config", name, value]);
    }
    std::fs::write(repo.join("README.md"), "hello\n").unwrap();
    git_in(&repo, &["add", "-A"]);
    git_in(&repo, &["commit", "-q", "-m", "initial"]);
    let managed = work_path.join("managed");
    crate::messaging::integrations::change(&s.hub, crate::messaging::integrations::Change { worktree_root_dir: Some(managed.to_string_lossy().into()), ..Default::default() }).unwrap();
    s.hub.store.save_document("workspaces", 0, json!({"version":2,"tables":{"workspaces":{"app":{"path":repo,"title":"app","sessionIds":[]}}},"global":{"initialized":true,"workspaceIds":["app"],"archivedSessionIds":[],"pinnedSessionIds":[]}})).unwrap();

    let kit = legacy_bot(&s, json!({"name":"Kit","backend_key":"claude","delegation":{"capabilities":{"targetScope":"Any"}}}), &repo).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    let main = publish_runtime(&s, "gui", "gui:main", json!({"title":"Kit","backend_key":"claude","status":"idle","cwd":repo}), json!([])).await;
    let main_id = main["sessions"][0]["id"].as_u64().unwrap();
    let main_principal = format!("kode:runtime:gui:{main_id}");
    bots(&s, json!({"action":"set_main_session","id":kit_id,"session":{"runtime":"gui","session_id":"gui:main"}})).await;
    let credential: Value = http.post(format!("{}/api/v1/messaging/native/{main_id}/credential", s.url)).bearer_auth(ADMIN).send().await.unwrap().json().await.unwrap();
    let spawned: Value = http.post(format!("{}/api/v1/messaging/session-tools/call", s.url)).bearer_auth(credential["token"].as_str().unwrap())
        .json(&json!({"name":"kode_sessions_create","arguments":{"title":"修复-登录","task":"Fix login","idempotency_key":"wt-1","cwd":repo,"runtime":"tui","worktree":{"branch":"feat/login"}}}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let helper = spawned["target"]["session_id"].as_str().unwrap().to_owned();
    let helper_id: u64 = helper.rsplit(':').next().unwrap().parse().unwrap();
    let path = std::path::PathBuf::from(spawned["worktree"]["path"].as_str().unwrap());
    let (_, task) = tasks(&s, json!({"action":"upsert","task":{"bot":kit_id,"title":"Fix login","session":{"runtime":"gui","session_id":format!("gui:1:{}", recorded.lock().creates.len())}}})).await;
    assert_eq!(task["task"]["session_id"], helper_id, "{task}");

    std::fs::write(path.join("login.rs"), "fn login() {}\n").unwrap();
    git_in(&path, &["add", "-A"]);
    git_in(&path, &["commit", "-q", "-m", "fix login"]);
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    // The child reported by itself: A suppresses the board echo, and B must
    // not wake it again with a worktree reminder.
    super::relay::remember_helper(&s.hub, &helper, &main_principal, "assignment-1", "修复-登录", Some(helper_id));
    let native = format!("gui:1:{}", recorded.lock().creates.len());
    let publication: crate::runtime::Publication = serde_json::from_value(json!({"runtime":"gui","boot_id":BOOT,"sessions":[{"session_id":native,"dto":{"title":"Fixture","backend_key":"claude","status":"busy","cwd":path},"events":[
        {"key":"w1a","kind":"session.status","payload":{"status":"busy"}},
    ]}]})).unwrap();
    s.ctx.runtimes.publish(&s.ctx, publication).unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    own_report(&s, &helper, &main_principal, "helper-own-report", "状态：完成，登录已修复。");
    let publication: crate::runtime::Publication = serde_json::from_value(json!({"runtime":"gui","boot_id":BOOT,"sessions":[{"session_id":native,"dto":{"title":"Fixture","backend_key":"claude","status":"idle","cwd":path},"events":[
        {"key":"w1b","kind":"message","payload":{"id":"w1b","role":"assistant","text":"Login fixed."}},
        {"key":"w1c","kind":"session.status","payload":{"status":"idle"}},
    ]}]})).unwrap();
    s.ctx.runtimes.publish(&s.ctx, publication).unwrap();
    let summary = messages_to(&s, &main_principal, "the worktree summary for the parent", |m| m.source.session_id == "kode:notice:worktree").await;
    assert!(summary.content.contains("feat/login") && summary.content.contains("请决定是否合入"), "{}", summary.content);
    tokio::time::sleep(std::time::Duration::from_millis(2600)).await;
    let all = s.hub.store.messages().unwrap();
    assert!(all.iter().all(|m| m.target.session_id != helper || m.source.session_id != "kode:notice:worktree"), "the delegated child was woken by a worktree reminder");
    assert!(!recorded.lock().inputs.iter().any(|t| t.contains("【任务 · Fix login】")), "the board echoed a report the child already sent");
}

#[tokio::test]
async fn a_restarted_main_conversation_follows_its_live_successor() {
    let s = server().await;
    let work = tempfile::tempdir().unwrap();
    let cwd = work.path().to_string_lossy().into_owned();
    let kit = legacy_bot(&s, json!({"name":"Kit","backend_key":"claude"}), work.path()).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    publish_runtime(&s, "dsh", "session-old", json!({"title":"Kit","backend_key":"dsh:claude","status":"idle","native_thread_id":"thread-fox","cwd":cwd}), json!([])).await;
    bots(&s, json!({"action":"set_main_session","id":kit_id,"session":{"runtime":"dsh","session_id":"session-old"}})).await;
    // A cold-start import retires the old row and republishes the same CLI
    // thread under a new dsh session id.
    publish_runtime(&s, "dsh", "session-old", json!({"title":"Kit","backend_key":"dsh:claude","status":"exited","native_thread_id":"thread-fox","cwd":cwd}), json!([])).await;
    let successor = publish_runtime(&s, "dsh", "session-new", json!({"title":"Kit","backend_key":"dsh:claude","status":"idle","native_thread_id":"thread-fox","cwd":cwd}), json!([])).await;
    let successor_id = successor["sessions"][0]["id"].as_u64().unwrap();
    let successor_principal = "session-new".to_owned();
    s.hub.store.register(crate::messaging::model::RegisterRequest {
        session_id: successor_principal.clone(), title: "Kit".into(), runtime: "kode".into(),
        owner_token: s.hub.store.db_token(&successor_principal).unwrap(),
    }).unwrap();

    // Delivery is not lost even before the pointer catches up.
    assert!(crate::messaging::ext::attention::post_to_main(&s.hub, &kit_id, "【测试】主会话跟随".into(), "follow.before".into(), None));
    let delivered = crate::messaging::ext::relay::post_to_main(&s.hub, &crate::messaging::bots::roster(&s.hub).unwrap().1.bots[0], "before", "follow.before.2", None);
    assert!(delivered.is_some(), "an exited pointer must resolve to the live successor");

    let followed = crate::messaging::bots::follow_main_sessions(&s.hub).unwrap();
    assert_eq!(followed, vec![kit_id.clone()], "the stale pointer is self-healed");
    let (revision, roster) = crate::messaging::bots::roster(&s.hub).unwrap();
    let main = roster.bots[0].main_session.as_ref().unwrap();
    assert_eq!(main.runtime, "dsh");
    assert_eq!(main.session_id, "session-new", "{main:?}");
    assert_eq!(s.ctx.runtimes.find("dsh", "session-new"), Some(successor_id));
    assert!(crate::messaging::bots::follow_main_sessions(&s.hub).unwrap().is_empty(), "idempotent");
    assert_eq!(crate::messaging::bots::roster(&s.hub).unwrap().0, revision, "no rewrite on a second pass");

    // A live, explicitly chosen main conversation is never replaced.
    publish_runtime(&s, "dsh", "session-other", json!({"title":"Other","backend_key":"dsh:claude","status":"idle","native_thread_id":"thread-owl","cwd":cwd}), json!([])).await;
    assert!(crate::messaging::bots::follow_main_sessions(&s.hub).unwrap().is_empty());
    assert_eq!(crate::messaging::bots::roster(&s.hub).unwrap().1.bots[0].main_session.as_ref().unwrap().session_id, "session-new");
}

#[tokio::test]
async fn a_child_session_is_never_promoted_to_a_bot_main_conversation() {
    let s = server().await;
    let work = tempfile::tempdir().unwrap();
    let cwd = work.path().to_string_lossy().into_owned();
    let kit = legacy_bot(&s, json!({"name":"Kit","backend_key":"claude"}), work.path()).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    publish_runtime(&s, "dsh", "session-old", json!({"title":"Kit","backend_key":"dsh:claude","status":"idle","native_thread_id":"thread-fox","cwd":cwd}), json!([])).await;
    bots(&s, json!({"action":"set_main_session","id":kit_id,"session":{"runtime":"dsh","session_id":"session-old"}})).await;
    publish_runtime(&s, "dsh", "session-old", json!({"title":"Kit","backend_key":"dsh:claude","status":"exited","native_thread_id":"thread-fox","cwd":cwd}), json!([])).await;
    // Same CLI thread, but registered as a helper in the session tree.
    publish_runtime(&s, "dsh", "session-child", json!({"title":"Helper","backend_key":"dsh:claude","status":"idle","native_thread_id":"thread-fox","cwd":cwd}), json!([])).await;
    s.hub.store.save_document(crate::messaging::session_tree::DOCUMENT, 0, json!({"version":1,"links":{
        "session-child":{"parent":"session-old","kind":"helper","title":"调研","created":crate::now_ms()}
    }})).unwrap();
    assert!(crate::messaging::bots::follow_main_sessions(&s.hub).unwrap().is_empty());
    assert_eq!(crate::messaging::bots::roster(&s.hub).unwrap().1.bots[0].main_session.as_ref().unwrap().session_id, "session-old");

    // Different folder, same alias graph: also not the same main line.
    let elsewhere = work.path().join("elsewhere");
    std::fs::create_dir_all(&elsewhere).unwrap();
    publish_runtime(&s, "dsh", "session-elsewhere", json!({"title":"Elsewhere","backend_key":"dsh:claude","status":"idle","native_thread_id":"thread-fox","cwd":elsewhere}), json!([])).await;
    let tree = s.hub.store.document(crate::messaging::session_tree::DOCUMENT).unwrap();
    s.hub.store.save_document(crate::messaging::session_tree::DOCUMENT, tree["revision"].as_u64().unwrap(), json!({"version":1,"links":{}})).unwrap();
    assert!(crate::messaging::bots::follow_main_sessions(&s.hub).unwrap().is_empty());
    assert_eq!(crate::messaging::bots::roster(&s.hub).unwrap().1.bots[0].main_session.as_ref().unwrap().session_id, "session-old");
}


/// A watch dispatcher on an older build wrote the bot's live successor back to
/// the cold `main_session` pointer as a `watch` child. That self-referential
/// edge must be dropped so the #182 heal loop can catch the pointer up.
#[tokio::test]
async fn a_poisoned_watch_edge_self_heals_without_touching_real_children() {
    let s = server().await;
    let work = tempfile::tempdir().unwrap();
    let cwd = work.path().to_string_lossy().into_owned();
    let kit = legacy_bot(&s, json!({"name":"Kit","backend_key":"claude"}), work.path()).await;
    let kit_id = kit["saved_id"].as_str().unwrap().to_owned();
    let old = json!({"title":"Kit","backend_key":"dsh:claude","status":"idle","native_thread_id":"thread-fox","cwd":cwd});
    publish_runtime(&s, "dsh", "session-old", old, json!([])).await;
    bots(&s, json!({"action":"set_main_session","id":kit_id,"session":{"runtime":"dsh","session_id":"session-old"}})).await;
    publish_runtime(&s, "dsh", "session-old", json!({"title":"Kit","backend_key":"dsh:claude","status":"exited","native_thread_id":"thread-fox","cwd":cwd}), json!([])).await;
    let successor = publish_runtime(&s, "dsh", "session-new", json!({"title":"Kit","backend_key":"dsh:claude","status":"idle","native_thread_id":"thread-fox","cwd":cwd}), json!([])).await;
    let successor_id = successor["sessions"][0]["id"].as_u64().unwrap();
    let tree = crate::messaging::session_tree::DOCUMENT;
    s.hub.store.save_document(tree, 0, json!({"version":1,"links":{
        "session-new":{"parent":"session-old","kind":"watch","title":"每日站会","child_id":successor_id,"created":crate::now_ms()},
        "session-child":{"parent":"session-old","kind":"helper","title":"调研","created":crate::now_ms()},
        "session-watch":{"parent":"session-old","kind":"watch","title":"巡查","created":crate::now_ms()}
    }})).unwrap();

    // Watches must recognise the alias main conversation for both serial-run
    // protection and report routing, even before the roster pointer moves.
    assert_eq!(super::watches::main_owner(&s.hub, successor_id).as_deref(), Some(kit_id.as_str()));
    let run = super::store::RunRecord {
        id: "run-1".into(), watch_id: "w1".into(), bot: kit_id.clone(), status: "running".into(),
        trigger: json!({}), session_id: Some(successor_id), session_uuid: Some("session-new".into()),
        workspace: None, summary: String::new(), error: None, seen: false,
        started: crate::now_ms(), finished: None,
    };
    assert!(super::watches::in_main(&s.hub, &run), "a run in the alias main is in_main");
    let main = crate::messaging::bots::MainSession { runtime: "dsh".into(), session_id: "session-old".into() };
    assert!(super::watches::same_main_line(&s.hub, &main, successor_id, Some("session-new")),
        "the successor is never written as a watch child of its own line");

    assert_eq!(crate::messaging::bots::follow_main_sessions(&s.hub).unwrap(), vec![kit_id.clone()]);
    let (revision, roster) = crate::messaging::bots::roster(&s.hub).unwrap();
    let pointer = roster.bots[0].main_session.as_ref().unwrap();
    assert_eq!(pointer.runtime, "dsh");
    assert_eq!(pointer.session_id, "session-new");
    let document = s.hub.store.document(tree).unwrap();
    assert!(document["value"]["links"]["session-new"].is_null(), "the poison edge is gone");
    assert_eq!(document["value"]["links"]["session-child"]["kind"], "helper", "a normal child link survives");
    assert_eq!(document["value"]["links"]["session-watch"]["kind"], "watch", "a real watch child survives");
    assert!(crate::messaging::bots::follow_main_sessions(&s.hub).unwrap().is_empty(), "idempotent");
    assert_eq!(crate::messaging::bots::roster(&s.hub).unwrap().0, revision, "no rewrite on a second pass");
}

#[tokio::test]
async fn a_watch_run_in_another_thread_is_not_the_bot_main_line() {
    let s = server().await;
    let work = tempfile::tempdir().unwrap();
    let cwd = work.path().to_string_lossy().into_owned();
    publish_runtime(&s, "dsh", "session-old", json!({"title":"Kit","backend_key":"dsh:claude","status":"exited","native_thread_id":"thread-fox","cwd":cwd}), json!([])).await;
    let successor = publish_runtime(&s, "dsh", "session-new", json!({"title":"Kit","backend_key":"dsh:claude","status":"idle","native_thread_id":"thread-fox","cwd":cwd}), json!([])).await;
    let successor_id = successor["sessions"][0]["id"].as_u64().unwrap();
    let watch = publish_runtime(&s, "dsh", "session-watch-child", json!({"title":"Watch","backend_key":"dsh:claude","status":"idle","native_thread_id":"thread-owl","cwd":cwd}), json!([])).await;
    let watch_id = watch["sessions"][0]["id"].as_u64().unwrap();
    let main = crate::messaging::bots::MainSession { runtime: "dsh".into(), session_id: "session-old".into() };
    assert!(super::watches::same_main_line(&s.hub, &main, successor_id, Some("session-new")));
    assert!(!super::watches::same_main_line(&s.hub, &main, watch_id, Some("session-watch-child")),
        "a genuine watch child of another CLI thread still gets its link");
}

#[tokio::test]
async fn exit_watch_recovers_a_delivered_completion_without_overwriting_final_text() {
    let s = server().await;
    let id = publish(&s.ctx, "exited", json!([]))["sessions"][0]["id"].as_u64().unwrap();
    s.hub.store.insert(serde_json::from_value(json!({
        "id":"report", "idempotency_key":"report",
        "source":{"node_id":"ext-test","session_id":"gui:1:1"},
        "target":{"node_id":"ext-test","session_id":"parent"},
        "content":"状态：完成\nVerified recovery", "status":"accepted",
        "created_at":1, "expires_at":9999999999999u64
    })).unwrap()).unwrap();
    let exit = super::watches::enrich(&s.hub, id, &json!({"final_message":{"text":" "}}), true);
    assert!(super::watch_spec::describe("session.exited", &exit).contains("Verified recovery"));
    let final_text = json!({"final_message":{"text":"Final answer"}});
    let exit = super::watches::enrich(&s.hub, id, &final_text, true);
    assert_eq!(exit["final_message"], final_text["final_message"]);
}

#[tokio::test]
async fn empty_gui_exit_is_ignored_but_a_started_turn_is_reportable() {
    let s = server().await;
    let published = publish(&s.ctx, "exited", json!([]));
    let id = published["sessions"][0]["id"].as_u64().unwrap();
    let mut dto = s.ctx.runtimes.snapshot(id).unwrap();
    s.hub.ext.store.append(id, "session.exited", &json!({})).unwrap();
    assert!(super::watches::empty_gui_exit(&s.hub, id, &dto));
    let snapshot = super::progress::snapshot(&s.hub, 0, None, None).await.unwrap();
    assert!(snapshot["sessions"].as_array().unwrap().is_empty());
    dto["runtime"] = json!("dsh");
    assert!(!super::watches::empty_gui_exit(&s.hub, id, &dto));
    dto["runtime"] = json!("gui");
    s.hub.ext.store.append(id, "session.turn_started", &json!({})).unwrap();
    assert!(!super::watches::empty_gui_exit(&s.hub, id, &dto));
    let snapshot = super::progress::snapshot(&s.hub, 0, None, None).await.unwrap();
    assert_eq!(snapshot["sessions"][0]["session_id"], id);
}

#[tokio::test]
async fn partner_main_overrides_stale_child_link_and_watch_history_and_rejects_a_new_link() {
    let s = server().await;
    s.hub.store.save_document("delegation-roles", 0, json!({"version":1,"roles":[{
        "id":"review","name":"Review","description":"Review changes","profileId":"builtin-claude","enabled":true
    }]})).unwrap();
    let target = "gui:main";
    let published = publish_as(&s.ctx, target, "claude", "idle", json!([]));
    let id = published["sessions"][0]["id"].as_u64().unwrap();
    let bot = bots(&s, json!({"action":"upsert","bot":{"name":"Main","backend_key":"claude"}})).await;
    bots(&s, json!({"action":"set_main_session","id":bot["saved_id"],"session":{"runtime":"gui","session_id":target}})).await;
    s.hub.store.save_document("session-tree", 0, json!({"version":1,"links":{
        (target): {"child_id":id,"kind":"helper","parent":"stale-parent"}
    }})).unwrap();
    s.hub.ext.store.insert_run(&super::store::RunRecord {
        id: "historical-run".into(), watch_id: "historical-watch".into(),
        bot: bot["saved_id"].as_str().unwrap().into(), status: "queued".into(), trigger: json!({}),
        session_id: None, session_uuid: None, workspace: None, summary: String::new(),
        error: None, seen: false, started: crate::now_ms(), finished: None,
    }).unwrap();
    s.hub.ext.store.run_started("historical-run", id, Some(target)).unwrap();
    s.hub.ext.store.finish_run("historical-run", "completed", "Prior report", None).unwrap();
    let http = reqwest::Client::new();
    let principal = s.hub.store.register(crate::messaging::model::RegisterRequest {
        session_id: target.into(), runtime: "gui".into(), title: "Main".into(), owner_token: None,
    }).unwrap();
    let catalog: Value = http.get(format!("{}/api/v1/messaging/session-tools/catalog",s.url))
        .bearer_auth(&principal.owner_token).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_ne!(catalog["memoryConfig"]["read_only"], true);
    assert_eq!(catalog["delegationAutoTrigger"], true);
    let caller = s.hub.store.register(crate::messaging::model::RegisterRequest {
        session_id: "different-parent".into(), runtime: "dsh".into(), title: "Parent".into(), owner_token: None,
    }).unwrap();
    let link = http.post(format!("{}/api/v1/messaging/session-tools/call",s.url))
        .bearer_auth(&caller.owner_token)
        .json(&json!({"name":"kode_sessions_link","arguments":{"session_id":id.to_string()}}))
        .send().await.unwrap();
    assert_eq!(link.status(), reqwest::StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn role_eval_route_requires_admin_and_filters_repo() {
    let s = server().await;
    let client = reqwest::Client::new();
    let endpoint = format!("{}/api/v1/messaging/evolution/roles", s.url);
    assert!(!client.get(&endpoint).send().await.unwrap().status().is_success());
    let get = |url: &str| client.get(url).bearer_auth(ADMIN);
    let empty: Value = get(&endpoint).send().await.unwrap().json().await.unwrap();
    assert_eq!(empty, json!([]));
    s.hub.store.save_document("session-tree", 0, json!({"links":{
        "child":{"agent":"codex","model":"test","created":1,"repo_slug":"org/repo"}
    }})).unwrap();
    s.hub.ext.store.set_state("session_create:fixture", &json!({"status":"completed","result":{
        "role_id":"review","target":{"node_id":"ext-test","session_id":"child"}
    }})).unwrap();
    let roles: Value = get(&format!("{endpoint}?repo=org/repo")).send().await.unwrap().json().await.unwrap();
    assert_eq!(roles[0]["role_key"], "review");
    let empty: Value = get(&format!("{endpoint}?repo=org/other")).send().await.unwrap().json().await.unwrap();
    assert_eq!(empty, json!([]));
}

mod proposal_tests;

#[tokio::test]
async fn pa_audit_bridge_replay() {
    use super::session_tools::{CallerCtx, exec_bot_task_update};
    // Drive reflection explicitly without racing the scheduled catch-up run.
    let s = unstarted_server().await;
    crate::messaging::pa_home::resource(&s.hub,"config",Some(&json!({"audit_github_prs":true}))).unwrap();
    let kit = bots(&s, json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude"}})).await;
    let bot = crate::messaging::bots::resolve(&s.hub, kit["saved_id"].as_str().unwrap()).unwrap().0;
    let mut caller = CallerCtx {
        session_id: "audit-public".into(), runtime: "gui".into(), runtime_id: None,
        cwd: Some(std::env::current_dir().unwrap().display().to_string()),
        backend_key: None, permission_mode: None,
    };
    let update = |c: &CallerCtx, args: Value| exec_bot_task_update(&s.hub,c,&bot,&args).unwrap();
    let start = json!({"title":"Ship fix","status":"in_progress"});
    let first = update(&caller,start.clone());
    assert_eq!(update(&caller,start.clone())["task_id"],first["task_id"]);
    let id = &first["task_id"];
    let missing = update(&caller,json!({"task_id":id,"status":"needs_user","detail":"PR Ready"}));
    assert_eq!(missing["missing"][0],"GitHub PR URL");
    assert_eq!(s.hub.ext.store.task(id.as_str().unwrap()).unwrap().unwrap().status,"in_progress");
    let store = &s.hub.ext.store;
    let preview = || store.preview_prs().unwrap();
    store.confirm_pr("first").unwrap();
    store.confirm_pr("first").unwrap();
    let snapshot = preview();
    store.confirm_pr("late").unwrap();
    store.ack_prs(snapshot["through"].as_u64().unwrap()).unwrap();
    store.ack_prs(999).unwrap();
    assert_eq!(preview()["verified"],1);
    let before = s.hub.ext.store.states_with_prefix("pa_direct:").unwrap().len();
    caller.session_id = "audit-incognito".into();
    let privacy_guard = crate::messaging::pa_local::INCOGNITO_TEST_LOCK.lock().await;
    crate::messaging::pa_local::register_incognito(99887767, Some(&caller.session_id));
    update(&caller,json!({"title":"Private","status":"in_progress"}));
    assert_eq!(s.hub.ext.store.states_with_prefix("pa_direct:").unwrap().len(),before);
    let _ = crate::messaging::pa_local::close_incognito(
        axum::Extension(s.ctx.clone()), axum::extract::Path(99887767),
    ).await.unwrap();
    drop(privacy_guard);
    let run = |dry| crate::messaging::pa_reflection::run(&s.ctx,&s.hub,json!({"dry_run":dry}),false);
    assert_eq!(run(true).await.unwrap()["verified_deliveries"]["verified"],1);
    assert_eq!(preview()["verified"],1);
    run(false).await.unwrap();
    assert_eq!(preview()["verified"],0);
}
mod delivery_audit;

#[tokio::test]
async fn activity_http_accepts_owner_tasks_and_refuses_blind_decisions() {
    let s = server().await;
    let router = crate::build_router_with_pairings(s.ctx.clone(), Default::default(), axum::Router::new());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/api/v1/activity",listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener,router).await.unwrap() });
    let bot = bots(&s,json!({"action":"upsert","bot":{"name":"Kit","backend_key":"claude"}})).await;
    let client = reqwest::Client::new();
    assert_eq!(client.get(&url).send().await.unwrap().status(),401);
    for kind in ["task","plan"] {
        let (_,body)=tasks(&s,json!({"action":"upsert","task":{"kind":kind,"bot":bot["saved_id"],"title":"Check","status":"needs_user","payload":{"steps":[{"title":"Verify"}]}}})).await;
        let key=format!("{kind}:{}",body["task"]["id"].as_str().unwrap());
        let page:Value=client.get(format!("{url}?status=pending&scope=all&limit=50")).bearer_auth(ADMIN).send().await.unwrap().json().await.unwrap();
        assert!(page["items"].as_array().unwrap().iter().any(|v|v["entity_key"]==key),"{page}");
        for action in ["complete","complete","reopen"]{
            let response=client.post(format!("{url}/act")).bearer_auth(ADMIN).json(&json!({"action":action,"entity_key":key})).send().await.unwrap();
            let status=response.status();
            assert_eq!(status,if kind=="plan"{409}else{200},"{kind} {action}: {}",response.text().await.unwrap());
        }
    }
    server.abort();
}

#[tokio::test]
async fn pa_workspace_approval_and_board_runtime_state_machine() {
    let server = server().await;
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().join("projects").join("sysmaid");
    let partner = bots(&server, json!({"action":"upsert","bot":{"name":"Partner","backend_key":"claude"}})).await;
    let bot_id = partner["saved_id"].as_str().unwrap();
    let partner = kode_relay_protocol::PaPartnerSummary {
        bot_id: bot_id.into(), name: "Partner".into(), messaging_node_id: Some(server.hub.node_id().into()),
        ..Default::default()
    };
    let args = json!({"bot_id":bot_id,"mode":"task","message":"Inspect sysmaid","cwd":cwd,
        "idempotency_key":"sysmaid-review"});
    let (board, _) = super::pa_dispatch::board_task(&server.hub, &args, &partner).unwrap();
    let pending = super::pa_dispatch::workspace_approval(&server.hub, &args, &partner, &board, cwd.to_str().unwrap())
        .unwrap().unwrap();
    let duplicate = super::pa_dispatch::workspace_approval(&server.hub, &args, &partner, &board, cwd.to_str().unwrap())
        .unwrap().unwrap();
    assert_eq!(duplicate["approval_id"], pending["approval_id"]);
    assert_eq!(pending["status"], "awaiting_workspace_approval");
    let id = pending["task_id"].as_str().unwrap();
    let record = || server.hub.ext.store.task(id).unwrap().unwrap();
    assert_eq!(record().status, "needs_user");
    assert!(!cwd.exists());

    let (status, result) = tasks(&server, json!({"action":"approve","id":pending["approval_id"]})).await;
    assert!(status.is_success(), "{result}");
    assert!(cwd.is_dir());
    assert!(super::pa_dispatch::workspace_approval(&server.hub, &args, &partner, &board, cwd.to_str().unwrap())
        .unwrap().is_none());

    let published = publish_runtime(&server, "gui", "gui:running-tool", json!({
        "title":"Worker","backend_key":"claude","status":"busy","native_process_id":std::process::id()
    }), json!([{
        "key":"command-one","kind":"tool_use","payload":{
            "id":"command-one","name":"exec_command","input":{"cmd":"cargo test --lib"},"status":"running"
        }
    }])).await;
    let id = published["sessions"][0]["id"].as_u64().unwrap();
    let mut task = record();
    task.session_id = Some(id);
    server.hub.ext.store.save_task(&task).unwrap();
    super::tasks::observe(&server.hub, id, "session.awaiting", &json!({"summary":"Approve command"}), 1);
    assert_eq!(record().status, "needs_user");
    assert!(record().reason.contains("Approve command"));
    super::tasks::observe(&server.hub, id, "session.awaiting_cleared", &json!({}), 2);
    assert_eq!(record().status, "in_progress");
    let dto = server.ctx.runtimes.snapshot(id).unwrap();
    let running = &dto["running_tool"];
    assert_eq!(running["summary"], "cargo test --lib", "{dto}");
    let now = running["started_at_ms"].as_u64().unwrap() + 3_600_000;
    super::tasks::check(&server.hub, now);
    assert_eq!(record().payload["runtime_status"]["running_tool"]["name"], "exec_command");
    assert_eq!(record().payload["runtime_status"]["tool_stalled"], true);
    let prefix = format!("task.{}.tool-stalled.", task.id);
    assert_eq!(server.hub.ext.store.states_with_prefix(&prefix).unwrap().len(), 1);
    super::tasks::check(&server.hub, now + 1000);
    assert_eq!(server.hub.ext.store.states_with_prefix(&prefix).unwrap().len(), 1);
}
