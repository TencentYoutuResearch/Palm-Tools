//! Deployment job registry: progress, failure, cancellation and idempotent
//! upgrades. GUI and DSH only ever see this state through the admin API.
use crate::remote_hosts::{
    deploy::{DeployExecutor, DeployRequest, BootstrapResult, Package, Platform, STEPS},
    records::{self, HostRecord, HostStore},
    ssh::CancelToken,
};
use anyhow::{bail, Result};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, future::Future, sync::Arc};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum JobStatus {
    Pending,
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct JobStep {
    pub step: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct JobState {
    pub id: String,
    pub status: JobStatus,
    #[serde(default)]
    pub node_id: Option<String>,
    pub display_name: String,
    pub upgrade: bool,
    pub steps: Vec<JobStep>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

struct Job {
    state: JobState,
    request: DeployRequest,
    cancel: CancelToken,
    started: bool,
}

pub struct Jobs {
    inner: Mutex<HashMap<String, Job>>,
    store: Arc<HostStore>,
}

/// Tokens the job created or saw must never appear in progress messages.
fn redact(text: &str, secrets: &[&str]) -> String {
    let mut out = text.to_string();
    for secret in secrets {
        if secret.len() >= 8 {
            out = out.replace(secret, "[redacted]");
        }
    }
    out
}

impl Jobs {
    pub fn new(store: Arc<HostStore>) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(HashMap::new()),
            store,
        })
    }

    pub fn create(&self, req: DeployRequest, node_exists: impl Fn(&str) -> bool) -> Result<JobState> {
        req.ssh.validate()?;
        if req.display_name.is_empty() {
            bail!("display name is required")
        }
        let existing = req.node_id.as_deref().filter(|id| node_exists(id));
        let upgrade = existing.is_some()
            || self.store.list().iter().any(|h| {
                h.ssh.host.eq_ignore_ascii_case(&req.ssh.host) && h.ssh.port == req.ssh.port
            });
        let id = uuid::Uuid::new_v4().simple().to_string();
        let state = JobState {
            id: id.clone(),
            status: JobStatus::Pending,
            node_id: existing.map(str::to_string),
            display_name: req.display_name.clone(),
            upgrade,
            steps: Vec::new(),
            error: None,
        };
        self.inner.lock().insert(
            id,
            Job {
                state: state.clone(),
                request: req,
                cancel: CancelToken::new(),
                started: false,
            },
        );
        Ok(state)
    }

    pub fn state(&self, id: &str) -> Option<JobState> {
        self.inner.lock().get(id).map(|j| j.state.clone())
    }

    #[doc(hidden)]
    pub fn cancel_token_for_test(&self, id: &str) -> CancelToken {
        self.inner.lock().get(id).map(|j| j.cancel.clone()).unwrap_or_default()
    }

    pub fn list(&self) -> Vec<JobState> {
        self.inner.lock().values().map(|j| j.state.clone()).collect()
    }

    pub fn cancel(&self, id: &str) -> Result<JobState> {
        let mut inner = self.inner.lock();
        let job = inner.get_mut(id).ok_or_else(|| anyhow::anyhow!("unknown deployment job"))?;
        job.cancel.cancel();
        if matches!(job.state.status, JobStatus::Pending | JobStatus::Running) {
            job.state.status = JobStatus::Cancelled;
            job.state.error = Some("deployment cancelled".into());
        }
        Ok(job.state.clone())
    }

    fn begin_step(&self, id: &str, step: &str) {
        if let Some(job) = self.inner.lock().get_mut(id) {
            job.state.status = JobStatus::Running;
            job.state.steps.push(JobStep {
                step: step.into(),
                status: "running".into(),
                message: None,
            });
        }
    }

    fn finish_step<T>(&self, id: &str, step: &str, result: &Result<T>, secrets: &[&str]) {
        if let Some(job) = self.inner.lock().get_mut(id) {
            if let Some(last) = job.state.steps.iter_mut().rev().find(|s| s.step == step) {
                match result {
                    Ok(_) => last.status = "done".into(),
                    Err(error) => {
                        last.status = "failed".into();
                        last.message = Some(redact(&error.to_string(), secrets));
                    }
                }
            }
        }
    }

    async fn mark<T, F>(&self, id: &str, step: &str, future: F, secrets: &[&str]) -> Result<T>
    where
        F: Future<Output = Result<T>>,
    {
        self.begin_step(id, step);
        let value = future.await;
        self.finish_step(id, step, &value, secrets);
        value
    }

    fn complete(&self, id: &str, status: JobStatus, node_id: Option<String>, error: Option<String>) {
        if let Some(job) = self.inner.lock().get_mut(id) {
            job.state.status = status;
            if node_id.is_some() {
                job.state.node_id = node_id;
            }
            job.state.error = error;
        }
    }

    fn start_parts(&self, id: &str) -> Result<(DeployRequest, CancelToken)> {
        let mut inner = self.inner.lock();
        let job = inner.get_mut(id).ok_or_else(|| anyhow::anyhow!("unknown deployment job"))?;
        if job.started {
            bail!("deployment job already started")
        }
        job.started = true;
        Ok((job.request.clone(), job.cancel.clone()))
    }

    /// Spawn the shared pipeline on the tokio runtime.
    pub fn start<E: DeployExecutor>(
        self: &Arc<Self>,
        id: &str,
        executor: E,
        local_node: String,
    ) -> Result<JobState> {
        let (req, cancel) = self.start_parts(id)?;
        let jobs = Arc::clone(self);
        let job_id = id.to_string();
        tokio::spawn(async move {
            jobs.run(&job_id, req, executor, local_node, cancel).await
        });
        self.state(id).ok_or_else(|| anyhow::anyhow!("deployment job disappeared"))
    }

    /// Run the pipeline (also used directly by unit tests with a mock executor).
    pub async fn run<E: DeployExecutor>(
        &self,
        id: &str,
        req: DeployRequest,
        executor: E,
        local_node: String,
        cancel: CancelToken,
    ) -> Result<()> {
        let state = self.state(id).ok_or_else(|| anyhow::anyhow!("unknown deployment job"))?;
        let mut secrets: Vec<String> = Vec::new();
        let outcome = self.pipeline(id, &req, &executor, &local_node, &cancel, &mut secrets).await;
        let secret_refs: Vec<&str> = secrets.iter().map(String::as_str).collect();
        match outcome {
            Ok(node_id) => {
                self.complete(id, JobStatus::Succeeded, Some(node_id), None);
                Ok(())
            }
            Err(error) => {
                let cancelled = cancel.is_cancelled()
                    || error.to_string().contains("operation cancelled")
                    || state.status == JobStatus::Cancelled;
                let status = if cancelled { JobStatus::Cancelled } else { JobStatus::Failed };
                let message = redact(&error.to_string(), &secret_refs);
                self.complete(id, status, None, Some(message));
                Err(error)
            }
        }
    }

    async fn pipeline<E: DeployExecutor>(
        &self,
        id: &str,
        req: &DeployRequest,
        executor: &E,
        local_node: &str,
        cancel: &CancelToken,
        secrets: &mut Vec<String>,
    ) -> Result<String> {
        debug_assert_eq!(STEPS.len(), 6);
        let check = || -> Result<()> {
            if cancel.is_cancelled() {
                bail!("operation cancelled")
            }
            Ok(())
        };
        check()?;
        let platform: Platform = self
            .mark(id, "probe", executor.probe(&req.ssh, cancel), &[])
            .await?;
        check()?;
        let package: Package = self
            .mark(
                id,
                "package",
                async { executor.package(&platform, req.package_override.as_ref()) },
                &[],
            )
            .await?;
        check()?;
        let staging = self
            .mark(id, "upload", executor.upload(&req.ssh, &package, cancel), &[])
            .await?;
        check()?;
        let boot: BootstrapResult = self
            .mark(
                id,
                "bootstrap",
                executor.bootstrap(&req.ssh, &staging, self.state(id).map(|s| s.upgrade).unwrap_or(false), local_node, cancel),
                &[],
            )
            .await?;
        secrets.push(boot.link_token.clone());
        check()?;
        self.mark(
            id,
            "register_peer",
            async { executor.register_peer(&boot, &req.ssh) },
            &secrets.iter().map(String::as_str).collect::<Vec<_>>(),
        )
        .await?;
        check()?;
        let mut record = self.store.get(&boot.node_id).unwrap_or_else(|| {
            HostRecord::new(&boot.node_id, req.ssh.clone())
        });
        record.ssh = req.ssh.clone();
        record.remote_port = Some(boot.remote_port);
        if !req.display_name.is_empty() {
            record.display_name = req.display_name.clone();
        }
        if let Some(old) = &req.node_id {
            records::add_alias(&mut record, old);
        }
        secrets.extend(record.services.dsh_web.as_ref().map(|s| s.token.clone()));
        secrets.extend(record.legacy_admin_token.clone());
        let stored = record.clone();
        self.mark(
            id,
            "save_host",
            async { self.store.upsert(stored) },
            &secrets.iter().map(String::as_str).collect::<Vec<_>>(),
        )
        .await?;
        Ok(boot.node_id)
    }
}
