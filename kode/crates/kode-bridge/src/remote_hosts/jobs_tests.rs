//! Unit tests for the shared deployment pipeline, using an injected executor.
use crate::remote_hosts::{
    deploy::{BootstrapResult, DeployExecutor, DeployRequest, Package, Platform, STEPS},
    jobs::{JobStatus, Jobs},
    records::HostStore,
    ssh::{CancelToken, SshTarget},
};
use anyhow::{bail, Result};
use parking_lot::Mutex;
use std::{path::PathBuf, sync::Arc};

const LINK: &str = "link-token-0123456789012345678901234567890123456789";

#[derive(Default)]
struct MockState {
    log: Vec<String>,
    peers: Vec<String>,
}

struct MockExecutor {
    state: Arc<Mutex<MockState>>,
    fail_at: Option<&'static str>,
    cancel_at: Option<&'static str>,
    cancel: Option<CancelToken>,
}

impl DeployExecutor for MockExecutor {
    async fn probe(&self, _target: &SshTarget, cancel: &CancelToken) -> Result<Platform> {
        self.tick("probe", cancel).await?;
        Ok(Platform { os: "Linux".into(), arch: "x86_64".into() })
    }
    fn package(&self, platform: &Platform, _requested: Option<&PathBuf>) -> Result<Package> {
        self.state.lock().log.push("package".into());
        if self.fail_at == Some("package") {
            bail!("bundle missing")
        }
        Ok(Package { local_path: PathBuf::from("/tmp/fake.tar.gz"), target: platform.target_triple() })
    }
    async fn upload(&self, _target: &SshTarget, _package: &Package, cancel: &CancelToken) -> Result<String> {
        self.tick("upload", cancel).await?;
        Ok("/tmp/kode-workbench.tar.gz".into())
    }
    async fn bootstrap(
        &self,
        _target: &SshTarget,
        _staging: &str,
        upgrade: bool,
        _local_node: &str,
        cancel: &CancelToken,
    ) -> Result<BootstrapResult> {
        self.tick("bootstrap", cancel).await?;
        self.state.lock().log.push(format!("bootstrap upgrade={upgrade}"));
        Ok(BootstrapResult { node_id: "ssh-test-node".into(), remote_port: 46767, link_token: LINK.into() })
    }
    fn register_peer(&self, result: &BootstrapResult, _target: &SshTarget) -> Result<()> {
        let mut state = self.state.lock();
        state.log.push("register_peer".into());
        if self.fail_at == Some("register_peer") {
            bail!("peer registration failed for {}", result.link_token)
        }
        state.peers.push(result.node_id.clone());
        Ok(())
    }
}

impl MockExecutor {
    async fn tick(&self, step: &'static str, cancel: &CancelToken) -> Result<()> {
        if cancel.is_cancelled() {
            bail!("operation cancelled")
        }
        self.state.lock().log.push(step.into());
        if self.cancel_at == Some(step) {
            if let Some(token) = &self.cancel {
                token.cancel();
            }
            bail!("operation cancelled")
        }
        if self.fail_at == Some(step) {
            bail!("{step} failed")
        }
        Ok(())
    }
}

fn request(node_id: Option<&str>) -> DeployRequest {
    DeployRequest {
        display_name: "dev-box".into(),
        ssh: SshTarget { host: "dev.example".into(), port: 2202, config_file: None, use_config_port: false },
        node_id: node_id.map(str::to_string),
        package_override: None,
    }
}

fn setup() -> (tempfile::TempDir, Arc<HostStore>, Arc<Jobs>, Arc<Mutex<MockState>>) {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(HostStore::open(dir.path().join("unified-hosts.json")).unwrap());
    let jobs = Jobs::new(Arc::clone(&store));
    (dir, store, jobs, Arc::new(Mutex::new(MockState::default())))
}

fn executor(state: Arc<Mutex<MockState>>, fail_at: Option<&'static str>, cancel_at: Option<&'static str>, cancel: Option<CancelToken>) -> MockExecutor {
    MockExecutor { state, fail_at, cancel_at, cancel }
}

#[tokio::test]
async fn steps_run_in_order_and_persist_one_host() {
    let (_dir, store, jobs, state) = setup();
    let created = jobs.create(request(None), |_| false).unwrap();
    jobs.run(&created.id, request(None), executor(Arc::clone(&state), None, None, None), "local-node".into(), CancelToken::new()).await.unwrap();
    let finished = jobs.state(&created.id).unwrap();
    assert_eq!(finished.status, JobStatus::Succeeded);
    assert_eq!(finished.node_id.as_deref(), Some("ssh-test-node"));
    assert_eq!(finished.steps.iter().map(|s| s.step.as_str()).collect::<Vec<_>>(), STEPS);
    assert!(finished.steps.iter().all(|s| s.status == "done"));
    let mut log = state.lock().log.clone();
    log.retain(|s| !s.starts_with("bootstrap upgrade="));
    assert_eq!(log, ["probe", "package", "upload", "bootstrap", "register_peer"].to_vec());
    assert_eq!(state.lock().peers, ["ssh-test-node"]);
    let hosts = store.list();
    assert_eq!(hosts.len(), 1);
    assert_eq!(hosts[0].display_name, "dev-box");
    assert_eq!(hosts[0].remote_port, Some(46767));
    assert_eq!(hosts[0].ssh.port, 2202);
}

#[tokio::test]
async fn repeat_deployment_is_an_idempotent_upgrade() {
    let (_dir, store, jobs, state) = setup();
    let first = jobs.create(request(None), |_| false).unwrap();
    jobs.run(&first.id, request(None), executor(Arc::clone(&state), None, None, None), "local-node".into(), CancelToken::new()).await.unwrap();
    let second = jobs.create(request(Some("ssh-test-node")), |id| store.get(id).is_some()).unwrap();
    assert!(second.upgrade);
    jobs.run(&second.id, request(Some("ssh-test-node")), executor(Arc::clone(&state), None, None, None), "local-node".into(), CancelToken::new()).await.unwrap();
    assert!(state.lock().log.iter().any(|s| s == "bootstrap upgrade=true"));
    assert_eq!(jobs.state(&second.id).unwrap().status, JobStatus::Succeeded);
    assert_eq!(store.list().len(), 1, "an upgrade must not add a second record");
}

#[tokio::test]
async fn failure_stops_before_peer_and_host_are_written() {
    let (_dir, store, jobs, state) = setup();
    let created = jobs.create(request(None), |_| false).unwrap();
    let result = jobs.run(&created.id, request(None), executor(Arc::clone(&state), Some("bootstrap"), None, None), "local-node".into(), CancelToken::new()).await;
    assert!(result.is_err());
    let finished = jobs.state(&created.id).unwrap();
    assert_eq!(finished.status, JobStatus::Failed);
    assert_eq!(finished.error.as_deref(), Some("bootstrap failed"));
    assert_eq!(finished.steps.len(), 4);
    assert_eq!(finished.steps.last().unwrap().status, "failed");
    assert!(state.lock().peers.is_empty());
    assert!(store.list().is_empty());
}

#[tokio::test]
async fn cancellation_stops_the_pipeline_and_redacts_tokens() {
    let (_dir, store, jobs, state) = setup();
    let created = jobs.create(request(None), |_| false).unwrap();
    jobs.cancel(&created.id).unwrap();
    let result = jobs.run(&created.id, request(None), executor(Arc::clone(&state), None, None, None), "local-node".into(), {
        let token = CancelToken::new();
        token.cancel();
        token
    }).await;
    assert!(result.is_err());
    assert_eq!(jobs.state(&created.id).unwrap().status, JobStatus::Cancelled);
    assert!(jobs.state(&created.id).unwrap().steps.is_empty());
    assert!(store.list().is_empty());

    let leaking = jobs.create(request(None), |_| false).unwrap();
    let _ = jobs.run(&leaking.id, request(None), executor(Arc::clone(&state), Some("register_peer"), None, None), "local-node".into(), CancelToken::new()).await;
    let error = jobs.state(&leaking.id).unwrap().error.unwrap();
    assert!(!error.contains(LINK), "logs must not contain link tokens: {error}");
    assert!(error.contains("[redacted]"));
}

#[tokio::test]
async fn cancellation_during_a_step_is_reported_as_cancelled() {
    let (_dir, _store, jobs, state) = setup();
    let created = jobs.create(request(None), |_| false).unwrap();
    let token = CancelToken::new();
    let result = jobs.run(&created.id, request(None), executor(Arc::clone(&state), None, Some("upload"), Some(token.clone())), "local-node".into(), token).await;
    assert!(result.is_err());
    assert_eq!(jobs.state(&created.id).unwrap().status, JobStatus::Cancelled);
    assert_eq!(jobs.state(&created.id).unwrap().steps.len(), 3);
}
