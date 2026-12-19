//! Exercise the installer entry point with real HTTP services and isolated stores.
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};

struct Service(u32);
impl Drop for Service {
    fn drop(&mut self) {
        #[cfg(unix)]
        let _ = std::process::Command::new("kill")
            .args(["-INT", &self.0.to_string()])
            .status();
        #[cfg(windows)]
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &self.0.to_string(), "/T", "/F"])
            .status();
    }
}
fn command(root: &Path) -> tokio::process::Command {
    command_from(root, Path::new(env!("CARGO_BIN_EXE_kode")))
}

fn command_from(root: &Path, binary: &Path) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(binary);
    command
        .arg("--kode-workbench-server")
        .args(["--bootstrap-workbench", "--connection-file"])
        .arg(root.join("workbench-connection.json"))
        .arg("--legacy-deployment")
        .arg(root.join("legacy/deployment.json"))
        .args([
            "--local-node",
            "desktop-test",
            "--link-token",
            "first-pairing-token-with-at-least-32-bytes",
        ])
        .env("KODE_WORKBENCH_CONNECTION", root.join("workbench-connection.json"))
        .env("HOME", root)
        .env("USERPROFILE", root)
        .env("KODE_MEMORY_ROOT", root.join("memory"))
        .env("KODE_CLOUD_SYNC_CONFIG", root.join("cloud.json"))
        .env("KODE_AGENT_HUB_HOME", root.join("agent-home"))
        .env("KODE_GUI_STATE_PATH", root.join("gui-state.json"))
        .kill_on_drop(true);
    command
}
async fn bootstrap(root: &Path) -> Value {
    // The long-lived service must not keep the caller's stdout pipe open; on
    // Windows that relies on the bootstrap sealing handle inheritance. Fail
    // fast instead of stalling the whole test binary if it regresses.
    let output = tokio::time::timeout(Duration::from_secs(120), command(root).output())
        .await
        .expect("bootstrap did not exit; a detached service likely inherited the stdout pipe")
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}
async fn node(root: &Path) -> Value {
    let connection: Value =
        serde_json::from_slice(&std::fs::read(root.join("workbench-connection.json")).unwrap())
            .unwrap();
    let token = std::fs::read_to_string(connection["token_file"].as_str().unwrap()).unwrap();
    reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap()
        .get(format!(
            "{}/api/v1/messaging/node",
            connection["url"].as_str().unwrap()
        ))
        .bearer_auth(token.trim())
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
async fn concurrent_frontends_share_identity_process_and_pairing_token() {
    let root = tempfile::tempdir().unwrap();
    let (first, second) = tokio::join!(bootstrap(root.path()), bootstrap(root.path()));
    assert_eq!(first, second);
    let running = node(root.path()).await;
    let _service = Service(running["pid"].as_u64().unwrap() as u32);
    assert_eq!(bootstrap(root.path()).await, first);
    assert_eq!(node(root.path()).await["pid"], running["pid"]);
    assert!(root.path().join("workbench.sqlite").exists());
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_second_installer_keeps_the_same_running_binary_and_its_shell() {
    use std::time::SystemTime;

    let root = tempfile::tempdir().unwrap();
    let dir = root.path();
    let staging = tempfile::tempdir().unwrap();
    let stage = staging.path().to_owned();
    let first = command(dir)
        .current_dir(&stage)
        .env("SHELL", "/bin/sh")
        .output()
        .await
        .unwrap();
    assert!(
        first.status.success(),
        "{}",
        String::from_utf8_lossy(&first.stderr)
    );
    let running = node(dir).await;
    let pid = running["pid"].as_u64().unwrap() as u32;
    let _service = Service(pid);
    staging.close().unwrap();
    assert_eq!(
        std::fs::read_link(format!("/proc/{pid}/cwd")).unwrap(),
        dir.canonicalize().unwrap(),
    );

    let connection: Value =
        serde_json::from_slice(&std::fs::read(dir.join("workbench-connection.json")).unwrap())
            .unwrap();
    let token = std::fs::read_to_string(connection["token_file"].as_str().unwrap()).unwrap();
    let origin = connection["url"].as_str().unwrap();
    let client = reqwest::Client::new();
    let shell: Value = client
        .post(format!("{origin}/api/v1/shells"))
        .bearer_auth(token.trim())
        .json(&json!({"cwd":dir,"cols":80,"rows":24}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let shell_url = format!("{origin}/api/v1/shells/{}", shell["id"]);

    let staged_binary = dir.join("another-upload");
    std::fs::copy(env!("CARGO_BIN_EXE_kode"), &staged_binary).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&staged_binary)
        .unwrap()
        .set_times(
            std::fs::FileTimes::new().set_modified(SystemTime::now() + Duration::from_secs(60)),
        )
        .unwrap();
    let receipt = command_from(dir, &staged_binary)
        .arg("--upgrade")
        .output()
        .await
        .unwrap();
    assert!(
        receipt.status.success(),
        "{}",
        String::from_utf8_lossy(&receipt.stderr)
    );
    assert_eq!(node(dir).await["pid"], running["pid"]);
    client
        .get(format!("{shell_url}/snapshot"))
        .bearer_auth(token.trim())
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    client
        .delete(shell_url)
        .bearer_auth(token.trim())
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
}

#[tokio::test]
async fn adopts_legacy_dsh_database_and_restarts_from_stable_binary() {
    let root = tempfile::tempdir().unwrap();
    let legacy = root.path().join("legacy");
    let data = legacy.join("state");
    std::fs::create_dir_all(&data).unwrap();
    let config = data.join("backend.json");
    let database = data.join("messages.sqlite");
    std::fs::write(
        &config,
        json!({"node_id":"existing-ssh-test","database":database,"peers":[]}).to_string(),
    )
    .unwrap();
    std::fs::write(
        data.join("admin.token"),
        "existing-administrator-token-at-least-32-bytes",
    )
    .unwrap();
    let release = legacy.join("release");
    std::fs::create_dir_all(release.join("bin")).unwrap();
    std::fs::copy(
        env!("CARGO_BIN_EXE_kode"),
        release.join(format!(
            "bin/kode-session-server{}",
            std::env::consts::EXE_SUFFIX
        )),
    )
    .unwrap();
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    std::fs::write(
        legacy.join("deployment.json"),
        json!({"nodeId":"existing-ssh-test","backendPort":port,"release":release}).to_string(),
    )
    .unwrap();
    let first = bootstrap(root.path()).await;
    assert_eq!(first["node_id"], "existing-ssh-test");
    let running = node(root.path()).await;
    let service = Service(running["pid"].as_u64().unwrap() as u32);
    let connection: Value = serde_json::from_slice(
        &std::fs::read(root.path().join("workbench-connection.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(
        PathBuf::from(connection["server_config"].as_str().unwrap()),
        config
    );
    assert!(!root.path().join("workbench.sqlite").exists());
    drop(service);
    for _ in 0..20 {
        tokio::time::sleep(Duration::from_millis(250)).await;
        if std::fs::remove_dir_all(&release).is_ok() {
            break;
        }
    }
    assert!(
        !release.exists(),
        "legacy release directory should be removable after service stop"
    );
    assert_eq!(bootstrap(root.path()).await, first);
    let restarted = node(root.path()).await;
    let _service = Service(restarted["pid"].as_u64().unwrap() as u32);
    assert_ne!(restarted["pid"], running["pid"]);
}
#[tokio::test]
async fn invalid_existing_connection_does_not_create_another_store() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(
        root.path().join("workbench-connection.json"),
        json!({"url":"https://backend.example","token_file":root.path().join("missing.token")})
            .to_string(),
    )
    .unwrap();
    let output = command(root.path()).output().await.unwrap();
    assert!(!output.status.success());
    assert!(!root.path().join("workbench.sqlite").exists());
    assert!(!root.path().join("workbench-server.json").exists());
}

#[tokio::test]
#[ignore = "requires an older Kode daemon through KODE_TEST_PREVIOUS_SERVER"]
async fn upgrade_preserves_the_existing_database_and_node_identity() {
    let previous = PathBuf::from(
        std::env::var_os("KODE_TEST_PREVIOUS_SERVER").expect("set previous server executable"),
    );
    let root = tempfile::tempdir().unwrap();
    let config = root.path().join("backend.json");
    let token = "upgrade-administrator-token-with-at-least-32-bytes";
    let token_file = root.path().join("admin.token");
    std::fs::write(&token_file, token).unwrap();
    std::fs::write(
        &config,
        json!({"node_id":"upgrade-test","database":root.path().join("existing.sqlite"),"peers":[]})
            .to_string(),
    )
    .unwrap();
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let url = format!("http://127.0.0.1:{port}");
    std::fs::write(root.path().join("workbench-connection.json"),json!({"url":url,"token_file":token_file,"server_command":previous,"server_config":config,"server_args":[]}).to_string()).unwrap();
    let mut old = tokio::process::Command::new(previous);
    old.arg("--config")
        .arg(&config)
        .arg("--token-file")
        .arg(&token_file)
        .args(["--bind", &format!("127.0.0.1:{port}")])
        .env("KODE_GUI_STATE_PATH", root.path().join("gui-state.json"))
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let mut child = old.spawn().unwrap();
    let client = reqwest::Client::new();
    for _ in 0..100 {
        if client
            .get(format!("{url}/api/v1/messaging/node"))
            .bearer_auth(token)
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let old_pid = child.id().unwrap();
    let document_url = format!("{url}/api/v1/messaging/workbench/documents/session-index");
    client
        .post(&document_url)
        .bearer_auth(token)
        .json(&json!({"expected_revision":0,"value":{"native_sessions":[],"sentinel":"retained"}}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let mut upgrade = command(root.path());
    upgrade.arg("--upgrade");
    // Our test is the old process's parent. Reap it while bootstrap waits
    // for shutdown, including on platforms that still list its zombie PID.
    let output = {
        let upgrade = upgrade.output();
        tokio::pin!(upgrade);
        tokio::select! {
            output = &mut upgrade => output.unwrap(),
            status = child.wait() => {
                assert!(status.unwrap().success());
                upgrade.await.unwrap()
            }
        }
    };
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let current = node(root.path()).await;
    let _service = Service(current["pid"].as_u64().unwrap() as u32);
    assert_eq!(current["node_id"], "upgrade-test");
    assert_ne!(current["pid"], old_pid);
    assert!(child.wait().await.unwrap().success());
    let document: Value = client
        .get(&document_url)
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(document["value"]["sentinel"], "retained");
    let again = command(root.path())
        .arg("--upgrade")
        .output()
        .await
        .unwrap();
    assert!(again.status.success());
    assert_eq!(node(root.path()).await["pid"], current["pid"]);
}

#[cfg(unix)]
#[tokio::test]
async fn upgrade_adopts_a_headless_endpoint_without_losing_its_lease_or_history() {
    use std::time::SystemTime;

    let root = tempfile::tempdir().unwrap();
    let dir = root.path();
    let home = dir.join("home");
    std::fs::create_dir(&home).unwrap();
    let previous = dir.join("previous-kode");
    let original = std::env::var_os("KODE_TEST_PREVIOUS_HEADLESS");
    let modified = if original.is_some() {
        // An older build copied during installation can look newer on disk.
        SystemTime::now() + Duration::from_secs(600)
    } else {
        SystemTime::UNIX_EPOCH + Duration::from_secs(1)
    };
    let source = original.unwrap_or_else(|| env!("CARGO_BIN_EXE_kode").into());
    std::fs::copy(source, &previous).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&previous)
        .unwrap()
        .set_times(std::fs::FileTimes::new().set_modified(modified))
        .unwrap();

    let isolated = |cmd: &mut tokio::process::Command| {
        cmd.env("HOME", &home)
            .env("CODEX_HOME", home.join(".codex"))
            .env("XDG_CONFIG_HOME", home.join("config"))
            .env("KODE_MEMORY_ROOT", home.join("memory"))
            .env("KODE_CLOUD_SYNC_CONFIG", home.join("cloud.json"))
            .env("KODE_GUI_STATE_PATH", dir.join("gui-state.json"))
            .env(
                "KODE_WORKBENCH_CONNECTION",
                dir.join("workbench-connection.json"),
            )
            .env_remove("KODE_MESSAGING_CONFIG")
            .env("SHELL", "/bin/sh");
    };
    let mut old = tokio::process::Command::new(previous);
    old.args(["headless", "--bind", "127.0.0.1:0"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    isolated(&mut old);
    let mut child = old.spawn().unwrap();
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()
        .unwrap();
    let (url, token) = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            if let Ok(Some((url, token, connection))) =
                kode_bridge::host_discovery::read_connection_with_token(
                    &dir.join("workbench-connection.json"),
                )
            {
                if client
                    .get(format!("{url}/api/v1/messaging/node"))
                    .bearer_auth(&token)
                    .send()
                    .await
                    .is_ok_and(|response| response.status().is_success())
                {
                    assert_eq!(connection.owner.as_deref(), Some("headless"));
                    break (url, token);
                }
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("headless service never published a working connection");
    let before = node(dir).await;
    assert_eq!(before["pid"].as_u64(), child.id().map(u64::from));
    let state: Value =
        serde_json::from_slice(&std::fs::read(home.join(".kode/state.json")).unwrap()).unwrap();
    let endpoint_token = state["bridge_token"].as_str().unwrap();
    let document_url = format!("{url}/api/v1/messaging/workbench/documents/session-index");
    client
        .post(&document_url)
        .bearer_auth(&token)
        .json(&json!({"expected_revision":0,"value":{"native_sessions":[],"sentinel":"retained"}}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();

    let shell_url = format!("{url}/api/v1/shells");
    let shell: Value = client
        .post(&shell_url)
        .bearer_auth(endpoint_token)
        .json(&json!({"cwd":dir,"cols":80,"rows":24}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let mut upgrade = command(dir);
    isolated(&mut upgrade);
    upgrade.args(["--upgrade", "--agent-authority", "--report-admin-token"]);
    let refused = upgrade.output().await.unwrap();
    if cfg!(target_os = "linux") {
        // Linux recognizes that the running service already uses this exact
        // binary, so the upgrade is a no-op and active terminals stay owned by
        // the same process.
        assert!(
            refused.status.success(),
            "{}",
            String::from_utf8_lossy(&refused.stderr)
        );
    } else {
        assert!(!refused.status.success());
        assert!(
            String::from_utf8_lossy(&refused.stderr).contains("active terminal"),
            "{}",
            String::from_utf8_lossy(&refused.stderr)
        );
    }
    assert_eq!(node(dir).await["pid"], before["pid"]);
    let shell_url = format!("{shell_url}/{}", shell["id"]);
    client
        .get(format!("{shell_url}/snapshot"))
        .bearer_auth(endpoint_token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    client
        .delete(shell_url)
        .bearer_auth(endpoint_token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();

    if cfg!(target_os = "linux") {
        // Linux already retained the identical running release, so there is no
        // restart to wait for and no replacement process to adopt.
        let after = node(dir).await;
        assert_eq!(after["pid"], before["pid"]);
        assert_eq!(after["node_id"], before["node_id"]);
        return;
    }

    let output = tokio::time::timeout(Duration::from_secs(30), async {
        let upgrade = upgrade.output();
        tokio::pin!(upgrade);
        tokio::select! {
            output = &mut upgrade => output.unwrap(),
            status = child.wait() => {
                assert!(status.unwrap().success());
                upgrade.await.unwrap()
            }
        }
    })
    .await
    .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let after = node(dir).await;
    let _service = Service(after["pid"].as_u64().unwrap() as u32);
    assert!(child.wait().await.unwrap().success());
    assert_ne!(after["pid"], before["pid"]);
    assert_eq!(after["node_id"], before["node_id"]);
    let receipt: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        receipt["remote_port"].as_u64(),
        reqwest::Url::parse(&url).unwrap().port().map(u64::from)
    );
    assert_eq!(receipt["admin_token"], token);
    let connection = kode_bridge::host_discovery::read_connection_with_token(
        &dir.join("workbench-connection.json"),
    )
    .unwrap()
    .unwrap()
    .2;
    assert!(connection.owner.is_none());
    let authority: Value = client
        .get(format!("{url}/api/v1/messaging/workbench/agent-authority"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(authority["node_id"], "desktop-test");
    let history: Value = client
        .get(document_url)
        .bearer_auth(endpoint_token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(history["value"]["sentinel"], "retained");
}

#[tokio::test]
async fn separate_existing_databases_are_never_silently_switched() {
    let root = tempfile::tempdir().unwrap();
    bootstrap(root.path()).await;
    let before = node(root.path()).await;
    let _service = Service(before["pid"].as_u64().unwrap() as u32);
    std::fs::create_dir(root.path().join("legacy")).unwrap();
    std::fs::write(
        root.path().join("legacy/deployment.json"),
        json!({"nodeId":"another-existing-store"}).to_string(),
    )
    .unwrap();
    let output = command(root.path()).output().await.unwrap();
    assert!(!output.status.success());
    assert_eq!(node(root.path()).await["pid"], before["pid"]);
    assert!(String::from_utf8_lossy(&output.stderr).contains("different identities"));
}
