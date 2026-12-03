use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use subtle::ConstantTimeEq;

#[derive(Clone, Default)]
pub struct DirectPairings {
    invites: Arc<Mutex<HashMap<String, Invite>>>,
    viewers: Arc<AtomicUsize>,
}

pub(super) struct Viewer(Arc<AtomicUsize>);

impl Drop for Viewer {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

#[derive(Clone, Serialize)]
pub struct Invite {
    pub pairing_id: String,
    pub secret: String,
    pub expires_at: u64,
}

impl DirectPairings {
    pub(super) fn viewers(&self) -> usize {
        self.viewers.load(Ordering::Relaxed)
    }

    pub(super) fn connect_viewer(&self) -> Viewer {
        self.viewers.fetch_add(1, Ordering::Relaxed);
        Viewer(self.viewers.clone())
    }

    pub fn create(&self) -> Result<Invite, &'static str> {
        let now = now_ms() / 1000;
        let mut invites = self.invites.lock();
        invites.retain(|_, item| item.expires_at > now);
        if invites.len() >= 128 {
            return Err("too many outstanding pairing invites");
        }
        let invite = Invite {
            pairing_id: uuid::Uuid::new_v4().simple().to_string(),
            secret: uuid::Uuid::new_v4().simple().to_string(),
            expires_at: now + 300,
        };
        invites.insert(invite.pairing_id.clone(), invite.clone());
        Ok(invite)
    }
}

pub(super) async fn create(
    Extension(pairings): Extension<DirectPairings>,
) -> Result<Json<Invite>, ApiError> {
    pairings
        .create()
        .map(Json)
        .map_err(|error| ApiError::BadRequest(error.into()))
}

#[derive(Deserialize)]
pub(super) struct Claim {
    secret: String,
}

pub(super) async fn claim(
    Extension(pairings): Extension<DirectPairings>,
    Extension(ctx): Extension<Arc<Ctx>>,
    Path(id): Path<String>,
    Json(claim): Json<Claim>,
) -> Result<Json<Value>, ApiError> {
    let mut invites = pairings.invites.lock();
    let item = invites
        .get(&id)
        .filter(|item| item.expires_at > now_ms() / 1000)
        .ok_or(ApiError::Unauthorized)?;
    if !bool::from(item.secret.as_bytes().ct_eq(claim.secret.as_bytes())) {
        return Err(ApiError::Unauthorized);
    }
    invites.remove(&id);
    let cloud = cloud_sync::CloudSyncManager::new(ctx.clone());
    Ok(Json(json!({
        "access_token": ctx.token.as_str(),
        "device_id": cloud.installation_id(),
        "device_name": cloud_sync::host_name(),
        "server_kind": "kode-bridge",
    })))
}

pub(super) async fn workers(Extension(ctx): Extension<Arc<Ctx>>) -> Json<Value> {
    let cloud = cloud_sync::CloudSyncManager::new(ctx);
    Json(json!({
        "workers": [{
            "worker_id": cloud.installation_id(),
            "name": cloud_sync::host_name(),
            "online": true,
            "last_seen_at": now_ms(),
            "kode_version": env!("CARGO_PKG_VERSION"),
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "inventory_capable": true,
            "bound": true,
        }]
    }))
}

pub(super) async fn revoke_binding() -> StatusCode {
    StatusCode::NO_CONTENT
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn direct_pairing_claim_is_single_use() {
        let pairings = DirectPairings::default();
        let router = build_router_with_pairings(
            build_test_ctx(Config::default(), "bridge-test".into()),
            pairings,
            Router::new(),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::new();
        let path = format!("{base}/api/v1/pairings");
        assert_eq!(client.post(&path).send().await.unwrap().status(), 401);
        let invite: Value = client
            .post(&path)
            .bearer_auth("bridge-test")
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        let claim = format!("{path}/{}/claim", invite["pairing_id"].as_str().unwrap());
        assert_eq!(
            client
                .post(&claim)
                .json(&json!({"secret":"wrong"}))
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        let body = json!({"secret":invite["secret"],"client_name":"phone"});
        let claimed: Value = client
            .post(&claim)
            .json(&body)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(claimed["access_token"], "bridge-test");
        assert_eq!(claimed["server_kind"], "kode-bridge");
        let health: Value = client
            .get(format!("{base}/api/v1/healthz"))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(health["status"], "ok");
        assert_eq!(health["server_kind"], "kode-bridge");
        let workers: Value = client
            .get(format!("{base}/api/v1/workers"))
            .bearer_auth("bridge-test")
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(workers["workers"][0]["online"], true);
        assert_eq!(
            client
                .delete(format!("{base}/api/v1/bindings/current"))
                .bearer_auth("bridge-test")
                .send()
                .await
                .unwrap()
                .status(),
            204
        );
        assert_eq!(
            client
                .post(claim)
                .json(&body)
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
    }
}
