//! Multi-device mirror and command isolation on one shared server.
use super::*;

#[tokio::test]
async fn worker_display_name_survives_registration_and_hostname_updates() {
    let dir = tempfile::tempdir().unwrap();
    let database_path = dir.path().join("sync.db");
    {
        let db = Connection::open(&database_path).unwrap();
        db.execute_batch(
            "CREATE TABLE devices(
               id TEXT PRIMARY KEY,
               installation_id TEXT NOT NULL UNIQUE,
               name TEXT NOT NULL,
               token_hash TEXT NOT NULL,
               created_at INTEGER NOT NULL,
               last_seen_at INTEGER NOT NULL,
               revoked_at INTEGER
             );",
        )
        .unwrap();
    }
    let state = ServerState::open(ServerConfig {
        database_path,
        public_url: "https://sync.example.com".into(),
    })
    .unwrap();
    let Json(first) = register_device(
        axum::extract::State(state.clone()),
        Json(RegisterDeviceReq {
            installation_id: "install".into(),
            name: "Kode Desktop".into(),
            hostname: Some("OFFICE-PC".into()),
            device_token: None,
        }),
    )
    .await
    .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(
        "Authorization",
        format!("Bearer {}", first.device_token.clone())
            .parse()
            .unwrap(),
    );
    let Json(renamed) = update_worker_profile(
        axum::extract::State(state.clone()),
        Path(first.device_id.clone()),
        headers.clone(),
        Json(UpdateWorkerProfileReq {
            display_name: "Office Windows".into(),
        }),
    )
    .await
    .unwrap();
    assert_eq!(renamed["display_name"], "Office Windows");

    let _ = register_device(
        axum::extract::State(state.clone()),
        Json(RegisterDeviceReq {
            installation_id: "install".into(),
            name: "Kode Desktop".into(),
            hostname: Some("OFFICE-PC-NEW".into()),
            device_token: Some(first.device_token),
        }),
    )
    .await
    .unwrap();
    let Json(directory) = list_workers(axum::extract::State(state), headers)
        .await
        .unwrap();
    let worker = &directory["workers"][0];
    assert_eq!(worker["worker_id"], first.device_id);
    assert_eq!(worker["name"], "Office Windows");
    assert_eq!(worker["display_name"], "Office Windows");
    assert_eq!(worker["hostname"], "OFFICE-PC-NEW");
}

#[tokio::test]
async fn worker_directory_lists_same_server_workers_and_marks_the_viewer() {
    let dir = tempfile::tempdir().unwrap();
    let state = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: "https://sync.example.com".into(),
    })
    .unwrap();
    {
        let db = state.inner.db.lock();
        for worker in ["office", "home"] {
            db.execute(
                "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                 VALUES(?1,?1,?1,?2,1,1)",
                params![worker, token_hash(worker)],
            )
            .unwrap();
        }
    }
    for worker in ["office", "home"] {
        let (tx, _rx) = mpsc::unbounded_channel();
        state.inner.agents.lock().insert(
            worker.into(),
            AgentConnection {
                connection_id: worker.into(),
                tx,
                kode_version: Some("0.2.2-test".into()),
                os: Some(if worker == "office" { "macos" } else { "linux" }.into()),
                arch: Some("arm64".into()),
                capabilities: vec!["inventory.v1".into()],
                sync_enabled: false,
                peer_link: false,
                messaging_node_id: None,
                peer_rate: Default::default(),
            },
        );
    }
    let mut headers = HeaderMap::new();
    headers.insert("Authorization", "Bearer office".parse().unwrap());
    let Json(directory) = list_workers(axum::extract::State(state), headers)
        .await
        .unwrap();
    let workers = directory["workers"].as_array().unwrap();
    assert_eq!(workers.len(), 2);
    assert_eq!(workers[0]["worker_id"], "home");
    assert_eq!(workers[0]["bound"], false);
    assert_eq!(workers[1]["worker_id"], "office");
    assert_eq!(workers[1]["bound"], true);
    assert_eq!(workers[1]["inventory_capable"], true);
}

#[tokio::test]
async fn desktop_monitor_binding_does_not_count_as_a_mobile_binding() {
    let dir = tempfile::tempdir().unwrap();
    let state = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: "https://sync.example.com".into(),
    })
    .unwrap();
    {
        let db = state.inner.db.lock();
        db.execute(
            "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
             VALUES('office','office','office',?1,1,1)",
            [token_hash("office-token")],
        )
        .unwrap();
    }
    let mut headers = HeaderMap::new();
    headers.insert("Authorization", "Bearer office-token".parse().unwrap());
    let Json(binding) = create_monitor_binding(
        axum::extract::State(state.clone()),
        axum::extract::Path("office".into()),
        headers,
    )
    .await
    .unwrap();
    assert_eq!(state.binding_count("office").unwrap(), 0);
    assert!(!state.sync_enabled("office").unwrap());
    let auth = state
        .mobile_auth(&binding.access_token, "workers.monitor")
        .unwrap();
    assert_eq!(auth.device_id, "office");
}

#[tokio::test]
async fn desktop_monitor_setup_activates_the_target_before_dispatch() {
    let dir = tempfile::tempdir().unwrap();
    let state = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: "https://sync.example.com".into(),
    })
    .unwrap();
    {
        let db = state.inner.db.lock();
        for worker in ["office", "home"] {
            db.execute(
                "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                 VALUES(?1,?1,?1,?2,1,1)",
                params![worker, token_hash(worker)],
            )
            .unwrap();
        }
    }
    let mut headers = HeaderMap::new();
    headers.insert("Authorization", "Bearer office".parse().unwrap());
    let Json(binding) = create_monitor_binding(
        axum::extract::State(state.clone()),
        axum::extract::Path("office".into()),
        headers,
    )
    .await
    .unwrap();
    let (tx, mut agent) = mpsc::unbounded_channel();
    state.inner.agents.lock().insert(
        "home".into(),
        AgentConnection {
            connection_id: "home".into(),
            tx,
            kode_version: Some("0.2.6".into()),
            os: Some("macos".into()),
            arch: Some("aarch64".into()),
            capabilities: Vec::new(),
            sync_enabled: false,
            peer_link: false,
            messaging_node_id: None,
            peer_rate: Default::default(),
        },
    );
    let mut headers = HeaderMap::new();
    headers.insert(
        "Authorization",
        format!("Bearer {}", binding.access_token).parse().unwrap(),
    );
    headers.insert("X-Kode-Worker-Id", "home".parse().unwrap());
    let request = tokio::spawn(mobile_setup::backends(
        axum::extract::State(state.clone()),
        headers,
    ));

    assert!(matches!(
        agent.recv().await.unwrap(),
        ServerFrame::BindingChanged {
            sync_enabled: true,
            ..
        }
    ));
    let ServerFrame::SetupRequest {
        request_id, kind, ..
    } = agent.recv().await.unwrap()
    else {
        panic!("expected setup request");
    };
    assert_eq!(kind, "backends");
    mobile_setup::complete(
        &state,
        "home",
        &request_id,
        "boot",
        200,
        json!({"backends": []}),
    )
    .unwrap();

    let response = request.await.unwrap().unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(state.sync_enabled("home").unwrap());
}

#[tokio::test]
async fn mobile_monitor_scope_routes_sessions_to_the_selected_worker() {
    let dir = tempfile::tempdir().unwrap();
    let state = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: "https://sync.example.com".into(),
    })
    .unwrap();
    {
        let db = state.inner.db.lock();
        for worker in ["office", "home"] {
            db.execute(
                "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                 VALUES(?1,?1,?1,?2,1,1)",
                params![worker, token_hash(worker)],
            )
            .unwrap();
        }
        db.execute(
            "INSERT INTO bindings(id,device_id,mobile_name,token_hash,scopes_json,created_at)
             VALUES('office','office','phone',?1,?2,1)",
            params![
                token_hash("office"),
                serde_json::to_string(&MONITOR_SCOPES).unwrap()
            ],
        )
        .unwrap();
    }
    for (worker, title) in [("office", "office session"), ("home", "home session")] {
        sync_session_snapshot(
            &state,
            worker,
            "boot",
            vec![AgentSession {
                local_id: 7,
                dto: json!({
                    "id": 7,
                    "backend_key": "codex",
                    "title": title,
                    "status": "idle",
                    "tokens": {}
                }),
            }],
        )
        .unwrap();
    }
    let mut headers = HeaderMap::new();
    headers.insert("Authorization", "Bearer office".parse().unwrap());
    headers.insert("X-Kode-Worker-Id", "home".parse().unwrap());
    let Json(list) = list_sessions(axum::extract::State(state.clone()), headers.clone())
        .await
        .unwrap();
    assert_eq!(list["sessions"][0]["title"], "home session");
    assert!(state.sync_enabled("home").unwrap());
    let Json(worker_list) = list_worker_sessions(
        axum::extract::State(state.clone()),
        Path("home".into()),
        headers,
    )
    .await
    .unwrap();
    assert_eq!(worker_list["sessions"][0]["title"], "home session");

    state
        .inner
        .db
        .lock()
        .execute(
            "UPDATE bindings SET scopes_json=?1 WHERE id='office'",
            [serde_json::to_string(&[
                "sessions.read",
                "sessions.content.read",
                "sessions.send",
            ])
            .unwrap()],
        )
        .unwrap();
    let mut legacy_headers = HeaderMap::new();
    legacy_headers.insert("Authorization", "Bearer office".parse().unwrap());
    legacy_headers.insert("X-Kode-Worker-Id", "home".parse().unwrap());
    let denied = list_sessions(axum::extract::State(state.clone()), legacy_headers.clone()).await;
    assert!(matches!(
        denied,
        Err(ApiError::Forbidden(message)) if message.contains("workers.monitor")
    ));
    let denied = list_worker_sessions(
        axum::extract::State(state),
        Path("home".into()),
        legacy_headers,
    )
    .await;
    assert!(matches!(
        denied,
        Err(ApiError::Forbidden(message)) if message.contains("workers.monitor")
    ));
}

#[tokio::test]
async fn monitor_and_mobile_lists_hide_duplicate_runtime_identity() {
    let dir = tempfile::tempdir().unwrap();
    let state = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: "https://sync.example.com".into(),
    })
    .unwrap();
    {
        let db = state.inner.db.lock();
        for worker in ["office", "home"] {
            db.execute(
                "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                 VALUES(?1,?1,?1,?2,1,1)",
                params![worker, token_hash(worker)],
            )
            .unwrap();
        }
        db.execute(
            "INSERT INTO bindings(id,device_id,mobile_name,token_hash,scopes_json,created_at)
             VALUES('office','office','phone',?1,?2,1)",
            params![
                token_hash("office"),
                serde_json::to_string(&MONITOR_SCOPES).unwrap()
            ],
        )
        .unwrap();
    }
    let sessions = [(1u64 << 40) + 17, (1u64 << 40) + 20, (1u64 << 40) + 24]
        .into_iter()
        .map(|local_id| AgentSession {
            local_id,
            dto: json!({
                "runtime": "gui",
                "owner_alive": true,
                "native_process_id": 10,
                "session_uuid": "same-session",
                "title": "same title",
                "status": "idle"
            }),
        })
        .collect();
    sync_session_snapshot(&state, "home", "boot", sessions).unwrap();

    let mut headers = HeaderMap::new();
    headers.insert("Authorization", "Bearer office".parse().unwrap());
    headers.insert("X-Kode-Worker-Id", "home".parse().unwrap());
    let Json(mobile) = list_sessions(axum::extract::State(state.clone()), headers.clone())
        .await
        .unwrap();
    assert_eq!(mobile["sessions"].as_array().unwrap().len(), 1);

    let Json(monitor) = list_worker_sessions(
        axum::extract::State(state),
        Path("home".into()),
        headers,
    )
    .await
    .unwrap();
    assert_eq!(monitor["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(monitor["sessions"][0]["session_uuid"], "same-session");
}

#[tokio::test]
async fn monitor_request_enables_target_sync_until_its_lease_expires() {
    let dir = tempfile::tempdir().unwrap();
    let state = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: "https://sync.example.com".into(),
    })
    .unwrap();
    {
        let db = state.inner.db.lock();
        for worker in ["office", "home"] {
            db.execute(
                "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                 VALUES(?1,?1,?1,?2,1,1)",
                params![worker, token_hash(worker)],
            )
            .unwrap();
        }
        db.execute(
            "INSERT INTO bindings(id,device_id,mobile_name,token_hash,scopes_json,created_at)
             VALUES('office','office','phone',?1,?2,1)",
            params![
                token_hash("office"),
                serde_json::to_string(&MONITOR_SCOPES).unwrap()
            ],
        )
        .unwrap();
    }
    let (tx, mut rx) = mpsc::unbounded_channel();
    state.inner.agents.lock().insert(
        "home".into(),
        AgentConnection {
            connection_id: "home-agent".into(),
            tx: tx.clone(),
            kode_version: Some("0.2.6".into()),
            os: Some("windows".into()),
            arch: Some("x86_64".into()),
            capabilities: Vec::new(),
            sync_enabled: false,
            peer_link: false,
            messaging_node_id: None,
            peer_rate: Default::default(),
        },
    );

    let mut headers = HeaderMap::new();
    headers.insert("Authorization", "Bearer office".parse().unwrap());
    headers.insert("X-Kode-Worker-Id", "home".parse().unwrap());
    let Json(initial) = list_worker_sessions(
        axum::extract::State(state.clone()),
        Path("home".into()),
        headers.clone(),
    )
    .await
    .unwrap();
    assert_eq!(initial["sessions"], json!([]));

    assert!(state.sync_enabled("home").unwrap());
    assert!(matches!(
        rx.try_recv().unwrap(),
        ServerFrame::BindingChanged {
            sync_enabled: true,
            ..
        }
    ));
    handle_agent_frame(
        &state,
        "home",
        AgentFrame::Hello {
            boot_id: "windows-boot".into(),
            sessions: vec![AgentSession {
                local_id: 3,
                dto: json!({
                    "id": 3,
                    "backend_key": "tcodex",
                    "title": "Windows probe",
                    "status": "idle",
                    "tokens": {}
                }),
            }],
            kode_version: Some("0.2.6".into()),
            os: Some("windows".into()),
            arch: Some("x86_64".into()),
            capabilities: Vec::new(),
            messaging_node_id: None,
        },
        &tx,
    )
    .unwrap();
    let Json(refreshed) = list_worker_sessions(
        axum::extract::State(state.clone()),
        Path("home".into()),
        headers,
    )
    .await
    .unwrap();
    assert_eq!(refreshed["sessions"][0]["title"], "Windows probe");

    state
        .inner
        .monitor_targets
        .lock()
        .insert("home".into(), now_ms().saturating_sub(MONITOR_TARGET_TTL_MS + 1));
    handle_agent_frame(&state, "home", AgentFrame::Ping, &tx).unwrap();

    assert!(!state.sync_enabled("home").unwrap());
    assert!(matches!(
        rx.try_recv().unwrap(),
        ServerFrame::BindingChanged {
            sync_enabled: false,
            ..
        }
    ));
}

#[tokio::test]
async fn worker_inventory_rejects_legacy_and_cross_worker_access_by_default() {
    let dir = tempfile::tempdir().unwrap();
    let state = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: "https://sync.example.com".into(),
    })
    .unwrap();
    {
        let db = state.inner.db.lock();
        for worker in ["office", "home"] {
            db.execute(
                "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                 VALUES(?1,?1,?1,?2,1,1)",
                params![worker, token_hash(worker)],
            )
            .unwrap();
        }
    }
    let (tx, _rx) = mpsc::unbounded_channel();
    state.inner.agents.lock().insert(
        "home".into(),
        AgentConnection {
            connection_id: "home".into(),
            tx,
            kode_version: Some("0.1.0".into()),
            os: Some("linux".into()),
            arch: Some("x86_64".into()),
            capabilities: Vec::new(),
            sync_enabled: false,
            peer_link: false,
            messaging_node_id: None,
            peer_rate: Default::default(),
        },
    );
    let mut headers = HeaderMap::new();
    headers.insert("Authorization", "Bearer home".parse().unwrap());
    let legacy = get_worker_inventory(
        axum::extract::State(state.clone()),
        Path("home".into()),
        headers.clone(),
    )
    .await;
    assert!(matches!(
        legacy,
        Err(ApiError::Conflict(message)) if message.contains("inventory.v1")
    ));
    let foreign = get_worker_inventory(
        axum::extract::State(state),
        Path("office".into()),
        headers,
    )
    .await;
    assert!(matches!(foreign, Err(ApiError::NotFound(_))));
}

#[tokio::test]
async fn worker_inventory_relays_a_typed_setup_result_to_an_online_worker() {
    let dir = tempfile::tempdir().unwrap();
    let state = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: "https://sync.example.com".into(),
    })
    .unwrap();
    *state.inner.allow_shared_inventory.lock() = true;
    {
        let db = state.inner.db.lock();
        for worker in ["office", "home"] {
            db.execute(
                "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                 VALUES(?1,?1,?1,?2,1,1)",
                params![worker, token_hash(worker)],
            )
            .unwrap();
        }
    }
    let (tx, mut agent) = mpsc::unbounded_channel();
    state.inner.agents.lock().insert(
        "home".into(),
        AgentConnection {
            connection_id: "home".into(),
            tx,
            kode_version: Some("0.2.2-test".into()),
            os: Some("linux".into()),
            arch: Some("x86_64".into()),
            capabilities: vec!["inventory.v1".into()],
            sync_enabled: false,
            peer_link: false,
            messaging_node_id: None,
            peer_rate: Default::default(),
        },
    );
    let mut headers = HeaderMap::new();
    headers.insert("Authorization", "Bearer office".parse().unwrap());
    let request = tokio::spawn(get_worker_inventory(
        axum::extract::State(state.clone()),
        Path("home".into()),
        headers,
    ));
    let frame = agent.recv().await.unwrap();
    let ServerFrame::SetupRequest { request_id, kind, .. } = frame else {
        panic!("expected setup request");
    };
    assert_eq!(kind, "worker_inventory");
    mobile_setup::complete(
        &state,
        "home",
        &request_id,
        "boot",
        200,
        serde_json::json!({
            "worker": {"kode_version": "0.2.2-test"},
            "resources": {},
            "agents": [],
            "adb": {"available": false, "devices": []},
            "capabilities": ["inventory.v1"]
        }),
    )
    .unwrap();
    let response = request.await.unwrap().unwrap();
    assert_eq!(response.status(), StatusCode::OK);
}

#[tokio::test]
async fn independent_devices_share_server_without_sharing_sessions_or_commands() {
    let dir = tempfile::tempdir().unwrap();
    let state = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: "https://sync.example.com".into(),
    })
    .unwrap();
    let mut headers = Vec::new();
    let mut agents = Vec::new();
    let mut buses = Vec::new();
    for device in ["office", "home"] {
        {
            let db = state.inner.db.lock();
            db.execute(
                "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                 VALUES(?1,?1,?1,'device-token-hash',1,1)",
                [device],
            )
            .unwrap();
            db.execute(
                "INSERT INTO bindings(id,device_id,mobile_name,token_hash,scopes_json,created_at)
                 VALUES(?1,?1,'phone',?2,?3,1)",
                params![
                    device,
                    token_hash(device),
                    serde_json::to_string(&MONITOR_SCOPES).unwrap()
                ],
            )
            .unwrap();
        }
        let mut auth = HeaderMap::new();
        auth.insert("Authorization", format!("Bearer {device}").parse().unwrap());
        headers.push(auth);
        let (tx, rx) = mpsc::unbounded_channel();
        state.inner.agents.lock().insert(
            device.into(),
            AgentConnection {
                connection_id: device.into(),
                tx,
                kode_version: Some("0.2.2-test".into()),
                os: Some("test".into()),
                arch: Some("arm64".into()),
                capabilities: vec!["inventory.v1".into()],
                sync_enabled: true,
                peer_link: false,
                messaging_node_id: None,
                peer_rate: Default::default(),
            },
        );
        agents.push(rx);
        buses.push(state.mobile_bus(device).subscribe());
        // Same boot and local IDs must still produce separate cloud sessions.
        sync_session_snapshot(&state, device, "boot", vec![AgentSession {
            local_id: 7,
            dto: json!({"id":7,"backend_key":"codex","title":device,"status":"idle","tokens":{}}),
        }]).unwrap();
    }
    let mut ids = Vec::new();
    for (index, title) in ["office", "home"].iter().enumerate() {
        let Json(list) = list_sessions(axum::extract::State(state.clone()), headers[index].clone())
            .await
            .unwrap();
        assert_eq!(list["sessions"].as_array().unwrap().len(), 1);
        assert_eq!(list["sessions"][0]["title"], *title);
        ids.push(list["sessions"][0]["id"].as_i64().unwrap());
        assert_eq!(buses[index].try_recv().unwrap().payload["title"], *title);
        assert!(buses[index].try_recv().is_err());
    }
    assert_ne!(ids[0], ids[1]);
    for index in 0..2 {
        let other = 1 - index;
        assert!(matches!(
            get_session(
                axum::extract::State(state.clone()),
                Path(ids[other]),
                headers[index].clone()
            )
            .await,
            Err(ApiError::NotFound(_))
        ));
        assert!(matches!(
            get_history(
                axum::extract::State(state.clone()),
                Path(ids[other]),
                Query(HistoryQuery {
                    from: None,
                    before: None,
                    limit: None
                }),
                headers[index].clone()
            )
            .await,
            Err(ApiError::NotFound(_))
        ));
        assert!(matches!(
            dispatch_mobile_command(
                &state,
                ids[other],
                &headers[index],
                "input",
                json!({"text":"wrong device"})
            ),
            Err(ApiError::NotFound(_))
        ));
        assert!(agents[other].try_recv().is_err());
        let (status, _) = dispatch_mobile_command(
            &state,
            ids[index],
            &headers[index],
            "input",
            json!({"text":"selected device"}),
        )
        .unwrap();
        assert_eq!(status, StatusCode::ACCEPTED);
        assert!(matches!(
            agents[index].try_recv().unwrap(),
            ServerFrame::Command {
                local_session_id: 7,
                ..
            }
        ));
        assert!(agents[other].try_recv().is_err());
        // Drain this device's command receipt before verifying event fanout.
        assert_eq!(buses[index].try_recv().unwrap().kind, "command.status");
    }
    persist_agent_event(
        &state,
        "office",
        "boot",
        7,
        AgentEnvelope {
            seq: None,
            protocol_version: "v1".into(),
            schema_version: 1,
            session_id: 7,
            ts: 42,
            kind: "message".into(),
            payload: json!({"role":"assistant","text":"office only"}),
        },
    )
    .unwrap();
    assert_eq!(buses[0].try_recv().unwrap().payload["text"], "office only");
    assert!(buses[1].try_recv().is_err());
    state.inner.agents.lock().remove("office");
    assert!(matches!(
        dispatch_mobile_command(
            &state,
            ids[0],
            &headers[0],
            "input",
            json!({"text":"offline"})
        ),
        Err(ApiError::Conflict(_))
    ));
    assert_eq!(
        dispatch_mobile_command(
            &state,
            ids[1],
            &headers[1],
            "input",
            json!({"text":"still online"})
        )
        .unwrap()
        .0,
        StatusCode::ACCEPTED
    );
    assert!(matches!(
        agents[1].try_recv().unwrap(),
        ServerFrame::Command { .. }
    ));
}

#[tokio::test]
async fn session_management_dispatches_rename_and_delete_to_the_owning_desktop() {
    let dir = tempfile::tempdir().unwrap();
    let state = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: "https://sync.example.com".into(),
    })
    .unwrap();
    {
        let db = state.inner.db.lock();
        db.execute(
            "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
             VALUES('office','office','office','device-token-hash',1,1)",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO bindings(id,device_id,mobile_name,token_hash,scopes_json,created_at)
             VALUES('office','office','phone',?1,?2,1)",
            params![
                token_hash("office"),
                serde_json::to_string(&MONITOR_SCOPES).unwrap()
            ],
        )
        .unwrap();
    }
    let (tx, mut agent) = mpsc::unbounded_channel();
    state.inner.agents.lock().insert(
        "office".into(),
        AgentConnection {
            connection_id: "office".into(),
            tx,
            kode_version: Some("0.2.2-test".into()),
            os: Some("test".into()),
            arch: Some("arm64".into()),
            capabilities: vec!["inventory.v1".into()],
            sync_enabled: true,
            peer_link: false,
            messaging_node_id: None,
            peer_rate: Default::default(),
        },
    );
    sync_session_snapshot(
        &state,
        "office",
        "boot",
        vec![AgentSession {
            local_id: 7,
            dto: json!({"id":7,"backend_key":"codex","title":"open","status":"idle","tokens":{}}),
        }],
    )
    .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert("Authorization", "Bearer office".parse().unwrap());
    let Json(list) = list_sessions(axum::extract::State(state.clone()), headers.clone())
        .await
        .unwrap();
    let session_id = list["sessions"][0]["id"].as_i64().unwrap();
    let (status, _) = rename_session(
        axum::extract::State(state.clone()),
        Path(session_id),
        headers.clone(),
        Json(json!({"title":"renamed"})),
    )
    .await
    .unwrap();
    assert_eq!(status, StatusCode::ACCEPTED);
    assert!(matches!(
        agent.try_recv().unwrap(),
        ServerFrame::Command {
            local_session_id: 7,
            ref kind,
            ref payload,
            ..
        } if kind == "rename" && payload["title"] == "renamed"
    ));

    let (status, _) = delete_session(
        axum::extract::State(state),
        Path(session_id),
        headers,
    )
    .await
    .unwrap();
    assert_eq!(status, StatusCode::ACCEPTED);
    assert!(matches!(
        agent.try_recv().unwrap(),
        ServerFrame::Command {
            local_session_id: 7,
            ref kind,
            ..
        } if kind == "delete"
    ));
}

#[tokio::test]
async fn executed_delete_cleans_up_a_stale_cloud_session() {
    let dir = tempfile::tempdir().unwrap();
    let state = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: "https://sync.example.com".into(),
    })
    .unwrap();
    {
        let db = state.inner.db.lock();
        db.execute(
            "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
             VALUES('office','office','office','office',1,1)",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO bindings(id,device_id,mobile_name,token_hash,scopes_json,created_at)
             VALUES('office-binding','office','phone',?1,?2,1)",
            params![
                token_hash("mobile"),
                serde_json::to_string(&MONITOR_SCOPES).unwrap()
            ],
        )
        .unwrap();
    }
    let (tx, mut agent) = mpsc::unbounded_channel();
    state.inner.agents.lock().insert(
        "office".into(),
        AgentConnection {
            connection_id: "office".into(),
            tx,
            kode_version: Some("0.2.2-test".into()),
            os: Some("macos".into()),
            arch: Some("aarch64".into()),
            capabilities: vec!["inventory.v1".into()],
            sync_enabled: true,
            peer_link: false,
            messaging_node_id: None,
            peer_rate: Default::default(),
        },
    );
    sync_session_snapshot(
        &state,
        "office",
        "boot",
        vec![AgentSession {
            local_id: 7,
            dto: json!({"id":7,"backend_key":"codex","title":"zombie","status":"idle","tokens":{}}),
        }],
    )
    .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert("Authorization", "Bearer mobile".parse().unwrap());
    let Json(list) = list_sessions(axum::extract::State(state.clone()), headers.clone())
        .await
        .unwrap();
    let session_id = list["sessions"][0]["id"].as_i64().unwrap();
    let mut events = state.mobile_bus("office").subscribe();
    let (_, Json(dispatched)) = dispatch_mobile_command(
        &state,
        session_id,
        &headers,
        "delete",
        json!({}),
    )
    .unwrap();
    let command_id = dispatched["command_id"].as_str().unwrap();
    assert!(matches!(
        agent.try_recv().unwrap(),
        ServerFrame::Command { ref kind, .. } if kind == "delete"
    ));

    update_command_result(&state, "office", command_id, "executed", None).unwrap();
    let Json(list) = list_sessions(axum::extract::State(state.clone()), headers)
        .await
        .unwrap();
    assert!(list["sessions"].as_array().unwrap().is_empty());
    let mut kinds = Vec::new();
    while let Ok(event) = events.try_recv() {
        kinds.push(event.kind);
    }
    assert!(kinds.iter().any(|kind| kind == "command.status"));
    assert!(kinds.iter().any(|kind| kind == "session.exited"));
}

#[tokio::test]
async fn offline_worker_sessions_are_removed_and_can_still_be_deleted() {
    let dir = tempfile::tempdir().unwrap();
    let state = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: "https://sync.example.com".into(),
    })
    .unwrap();
    {
        let db = state.inner.db.lock();
        db.execute(
            "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
             VALUES('offline','offline','offline','device-token-hash',1,1)",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO bindings(id,device_id,mobile_name,token_hash,scopes_json,created_at)
             VALUES('offline','offline','phone',?1,?2,1)",
            params![
                token_hash("offline"),
                serde_json::to_string(&MONITOR_SCOPES).unwrap()
            ],
        )
        .unwrap();
    }
    sync_session_snapshot(
        &state,
        "offline",
        "boot",
        vec![AgentSession {
            local_id: 11,
            dto: json!({
                "id":11,
                "backend_key":"tcodex",
                "title":"stale",
                "status":"idle",
                "tokens":{}
            }),
        }],
    )
    .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert("Authorization", "Bearer offline".parse().unwrap());
    let Json(list) = list_sessions(axum::extract::State(state.clone()), headers.clone())
        .await
        .unwrap();
    let session_id = list["sessions"][0]["id"].as_i64().unwrap();

    let (status, Json(receipt)) = delete_session(
        axum::extract::State(state.clone()),
        Path(session_id),
        headers.clone(),
    )
    .await
    .unwrap();
    assert_eq!(status, StatusCode::ACCEPTED);
    assert_eq!(receipt["status"], "executed");
    assert_eq!(receipt["offline_cleanup"], true);

    let Json(list) = list_sessions(axum::extract::State(state), headers)
        .await
        .unwrap();
    assert!(list["sessions"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn disconnect_expires_every_live_session_for_that_worker() {
    let dir = tempfile::tempdir().unwrap();
    let state = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: "https://sync.example.com".into(),
    })
    .unwrap();
    {
        let db = state.inner.db.lock();
        db.execute(
            "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
             VALUES('worker','worker','worker','hash',1,1)",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO bindings(id,device_id,mobile_name,token_hash,scopes_json,created_at)
             VALUES('worker','worker','phone',?1,?2,1)",
            params![
                token_hash("worker"),
                serde_json::to_string(&MONITOR_SCOPES).unwrap()
            ],
        )
        .unwrap();
    }
    let sessions = [21, 22]
        .into_iter()
        .map(|local_id| AgentSession {
            local_id,
            dto: json!({
                "id":local_id,
                "backend_key":"tcodex",
                "title":format!("session-{local_id}"),
                "status":"idle",
                "tokens":{}
            }),
        })
        .collect();
    sync_session_snapshot(&state, "worker", "boot", sessions).unwrap();
    expire_worker_sessions(&state, "worker", None).unwrap();

    let mut headers = HeaderMap::new();
    headers.insert("Authorization", "Bearer worker".parse().unwrap());
    let Json(list) = list_sessions(axum::extract::State(state), headers)
        .await
        .unwrap();
    assert!(list["sessions"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn offline_worker_removal_revokes_bindings_sessions_and_directory_entry() {
    let dir = tempfile::tempdir().unwrap();
    let state = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: "https://sync.example.com".into(),
    })
    .unwrap();
    {
        let db = state.inner.db.lock();
        for worker in ["office", "zombie"] {
            db.execute(
                "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                 VALUES(?1,?1,?1,?2,1,1)",
                params![worker, token_hash(&format!("{worker}-token"))],
            )
            .unwrap();
        }
        db.execute(
            "INSERT INTO bindings(id,device_id,mobile_name,token_hash,scopes_json,created_at)
             VALUES('zombie-binding','zombie','phone',?1,?2,1)",
            params![
                token_hash("zombie-token"),
                serde_json::to_string(&MONITOR_SCOPES).unwrap()
            ],
        )
        .unwrap();
    }
    sync_session_snapshot(
        &state,
        "zombie",
        "boot",
        vec![AgentSession {
            local_id: 7,
            dto: json!({
                "id": 7,
                "backend_key": "codex",
                "title": "stale debug session",
                "status": "idle",
                "tokens": {}
            }),
        }],
    )
    .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(
        "Authorization",
        "Bearer office-token".parse().unwrap(),
    );

    let Json(removed) = remove_worker(
        axum::extract::State(state.clone()),
        Path("zombie".into()),
        headers.clone(),
    )
    .await
    .unwrap();
    assert_eq!(removed["removed"], true);
    assert_eq!(removed["sessions_exited"], 1);
    assert_eq!(removed["bindings_revoked"], 1);

    let Json(directory) = list_workers(axum::extract::State(state.clone()), headers)
        .await
        .unwrap();
    assert_eq!(directory["workers"].as_array().unwrap().len(), 1);
    assert_eq!(directory["workers"][0]["worker_id"], "office");
    let db = state.inner.db.lock();
    let binding_revoked: Option<i64> = db
        .query_row(
            "SELECT revoked_at FROM bindings WHERE id='zombie-binding'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(binding_revoked.is_some());
    let worker_revoked: Option<i64> = db
        .query_row(
            "SELECT revoked_at FROM devices WHERE id='zombie'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(worker_revoked.is_some());
    drop(db);

    let register = register_device(
        axum::extract::State(state),
        Json(RegisterDeviceReq {
            installation_id: "zombie".into(),
            name: "zombie".into(),
            hostname: Some("zombie".into()),
            device_token: Some("zombie-token".into()),
        }),
    )
    .await;
    assert!(matches!(register, Err(ApiError::Forbidden(_))));
}

#[tokio::test]
async fn online_worker_cannot_be_removed() {
    let dir = tempfile::tempdir().unwrap();
    let state = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: "https://sync.example.com".into(),
    })
    .unwrap();
    {
        let db = state.inner.db.lock();
        for worker in ["office", "active"] {
            db.execute(
                "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                 VALUES(?1,?1,?1,?2,1,1)",
                params![worker, token_hash(&format!("{worker}-token"))],
            )
            .unwrap();
        }
    }
    let (tx, _rx) = mpsc::unbounded_channel();
    state.inner.agents.lock().insert(
        "active".into(),
        AgentConnection {
            connection_id: "active".into(),
            tx,
            kode_version: Some("0.2.2-test".into()),
            os: Some("macos".into()),
            arch: Some("aarch64".into()),
            capabilities: vec!["inventory.v1".into()],
            sync_enabled: false,
            peer_link: false,
            messaging_node_id: None,
            peer_rate: Default::default(),
        },
    );
    let mut headers = HeaderMap::new();
    headers.insert(
        "Authorization",
        "Bearer office-token".parse().unwrap(),
    );
    let result = remove_worker(
        axum::extract::State(state),
        Path("active".into()),
        headers,
    )
    .await;
    assert!(matches!(result, Err(ApiError::Conflict(_))));
}

#[tokio::test]
async fn legacy_mobile_binding_cannot_remove_another_worker() {
    let dir = tempfile::tempdir().unwrap();
    let state = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: "https://sync.example.com".into(),
    })
    .unwrap();
    {
        let db = state.inner.db.lock();
        for worker in ["bound", "zombie"] {
            db.execute(
                "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                 VALUES(?1,?1,?1,?2,1,1)",
                params![worker, token_hash(&format!("{worker}-token"))],
            )
            .unwrap();
        }
        db.execute(
            "INSERT INTO bindings(id,device_id,mobile_name,token_hash,scopes_json,created_at)
             VALUES('legacy','bound','phone',?1,?2,1)",
            params![
                token_hash("legacy-mobile-token"),
                serde_json::to_string(&["sessions.read"]).unwrap()
            ],
        )
        .unwrap();
    }
    let mut headers = HeaderMap::new();
    headers.insert(
        "Authorization",
        "Bearer legacy-mobile-token".parse().unwrap(),
    );
    let result = remove_worker(
        axum::extract::State(state),
        Path("zombie".into()),
        headers,
    )
    .await;
    assert!(matches!(result, Err(ApiError::Forbidden(_))));
}

// --- Unified kode.json/v1 mobile stream wire ---------------------------------

use futures_util::StreamExt;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, http::HeaderValue};

type MobileWs = tokio_tungstenite::WebSocketStream<
    tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
>;

struct MobileHarness {
    _dir: tempfile::TempDir,
    state: ServerState,
    origin: String,
    server: tokio::task::JoinHandle<()>,
}

impl MobileHarness {
    async fn new(heartbeat_ms: Option<u64>) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let state = ServerState::open(ServerConfig {
            database_path: dir.path().join("sync.db"),
            public_url: origin.clone(),
        })
        .unwrap();
        {
            let db = state.inner.db.lock();
            db.execute(
                "INSERT INTO devices(id,installation_id,name,token_hash,created_at,last_seen_at)
                 VALUES('office','office','office',?1,1,1)",
                [token_hash("office-token")],
            )
            .unwrap();
            db.execute(
                "INSERT INTO bindings(id,device_id,mobile_name,token_hash,scopes_json,created_at)
                 VALUES('binding','office','phone',?1,?2,1)",
                params![
                    token_hash("phone-token"),
                    serde_json::to_string(&MONITOR_SCOPES).unwrap()
                ],
            )
            .unwrap();
        }
        if let Some(ms) = heartbeat_ms {
            state.inner.mobile_heartbeat_ms.store(ms, Ordering::Relaxed);
        }
        let router = build_router(state.clone());
        let server = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        Self { _dir: dir, state, origin, server }
    }

    async fn phone(&self) -> MobileWs {
        let mut request = format!("ws://{}/ws", self.origin.trim_start_matches("http://"))
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("Authorization", HeaderValue::from_static("Bearer phone-token"));
        tokio_tungstenite::connect_async(request).await.unwrap().0
    }
}

impl Drop for MobileHarness {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn next_frame(ws: &mut MobileWs) -> Value {
    serde_json::from_str(
        tokio::time::timeout(Duration::from_secs(3), ws.next())
            .await
            .expect("mobile frame timeout")
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap(),
    )
    .unwrap()
}

fn live_session(local_id: u64, title: &str) -> AgentSession {
    AgentSession {
        local_id,
        dto: json!({"id":local_id,"backend_key":"codex","title":title,"status":"idle","tokens":{}}),
    }
}

#[tokio::test]
async fn history_pulls_one_page_without_republishing_or_rewinding_the_live_session() {
    use tokio_tungstenite::tungstenite::Message as WsMessage;

    let harness = MobileHarness::new(None).await;
    let mut req = format!(
        "{}/api/v1/agent/ws?device_id=office",
        harness.origin.replace("http://", "ws://")
    ).into_client_request().unwrap();
    req.headers_mut().insert("Authorization", HeaderValue::from_static("Bearer office-token"));
    let (mut agent, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    assert_eq!(next_frame(&mut agent).await["sync_enabled"], true);
    let mut bus = harness.state.mobile_bus("office").subscribe();
    agent.send(WsMessage::Text(json!({
        "type":"hello","boot_id":"boot","capabilities":[kode_relay_protocol::FEATURE_SETUP_HISTORY],
        "sessions":[{"local_id":77,"dto":{"id":77,"status":"idle","title":"current"}}]
    }).to_string())).await.unwrap();
    let created = tokio::time::timeout(Duration::from_secs(2), bus.recv()).await.unwrap().unwrap();
    let cloud = created.session_id;
    assert_ne!(cloud, 77);
    let client = reqwest::Client::new();
    let get = || {
        let request = client.get(format!("{}/api/v1/sessions/{cloud}/history?from=0&limit=9999", harness.origin))
            .bearer_auth("phone-token").timeout(Duration::from_secs(3));
        tokio::spawn(async move {
            request.send().await.unwrap().error_for_status().unwrap().json::<Value>().await.unwrap()
        })
    };
    let pending = get();
    let request = next_frame(&mut agent).await;
    assert_eq!(request["kind"], kode_relay_protocol::SETUP_KIND_HISTORY);
    assert_eq!(request["payload"], json!({"local_session_id":77,"from":0,"limit":2000}));
    // Live traffic must continue while the page is outstanding.
    let live = json!({"session_id":77,"ts":20,"type":"message","seq":42,"payload":{"text":"new"}});
    let queued = json!({"session_id":77,"ts":21,"type":"message","seq":43,"payload":{"text":"queued"}});
    agent.send(WsMessage::Text(json!({
        "type":"event","boot_id":"boot","local_session_id":77,"event":live
    }).to_string())).await.unwrap();
    assert_eq!(tokio::time::timeout(Duration::from_secs(2), bus.recv()).await.unwrap().unwrap().upstream_seq, Some(42));
    agent.send(WsMessage::Text(json!({
        "type":"setup.result","request_id":request["request_id"],"boot_id":"boot","status":200,
        "body":{"events":[
            {"session_id":77,"ts":10,"type":"session.updated","seq":40,"payload":{"id":77,"title":"old"}},
            {"session_id":77,"ts":11,"type":"session.status","payload":{"status":"exited"}},
            {"session_id":77,"ts":12,"type":"pty_bytes","payload":{}},
            {"session_id":78,"ts":13,"type":"message","payload":{"text":"wrong session"}},
            live, queued
        ]}
    }).to_string())).await.unwrap();
    let result = pending.await.unwrap();
    let events = result["events"].as_array().unwrap();
    assert_eq!(events.len(), 3);
    assert_eq!(events[0]["session_id"], cloud);
    assert_eq!(events[0]["payload"]["id"], cloud);
    assert_eq!(events[0]["upstream_seq"], 40);
    assert!(events[0]["seq"].is_null());
    assert_eq!(events[1]["payload"]["text"], "new");
    assert_eq!(live_session_dtos(&harness.state, "office").unwrap()[0]["title"], "current");
    assert!(bus.try_recv().is_err());

    // A history read that outruns the live socket must not swallow that
    // delivery for other viewers, nor turn duplicate frames into new events.
    for _ in 0..2 {
        agent.send(WsMessage::Text(json!({
            "type":"event","boot_id":"boot","local_session_id":77,"event":queued
        }).to_string())).await.unwrap();
    }
    assert_eq!(tokio::time::timeout(Duration::from_secs(2), bus.recv()).await.unwrap().unwrap().upstream_seq, Some(43));
    let pending = get();
    let request = next_frame(&mut agent).await;
    agent.send(WsMessage::Text(json!({
        "type":"setup.result","request_id":request["request_id"],"boot_id":"other-boot","status":200,
        "body":{"events":[{"session_id":77,"ts":30,"type":"message","payload":{"text":"reused id"}}]}
    }).to_string())).await.unwrap();
    assert_eq!(pending.await.unwrap(), result);
    assert!(bus.try_recv().is_err());
    harness.state.inner.agents.lock().remove("office");
    assert_eq!(get().await.unwrap(), result, "offline reads retain the merged window");
}

#[test]
fn mobile_seq_cursors_are_per_device_and_publish_all_stays_monotonic() {
    let dir = tempfile::tempdir().unwrap();
    let state = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: "https://sync.example.com".into(),
    })
    .unwrap();
    let mut office = state.mobile_bus("office").subscribe();
    let mut home = state.mobile_bus("home").subscribe();
    state.publish("office", cloud_event(0, "message", json!({"text":"one"})));
    state.publish_all_mobile(cloud_event(0, "message", json!({"text":"all"})));
    assert_eq!(office.try_recv().unwrap().seq, Some(1));
    assert_eq!(office.try_recv().unwrap().seq, Some(2));
    assert_eq!(home.try_recv().unwrap().seq, Some(1));
    assert!(office.try_recv().is_err());
    assert!(home.try_recv().is_err());
    assert_eq!(state.latest_seq("office"), 2);
    assert_eq!(state.latest_seq("home"), 1);
}

#[tokio::test]
async fn mobile_hello_advertises_canonical_handshake_and_legacy_fields() {
    let harness = MobileHarness::new(None).await;
    // Advance this worker's cursor before the phone subscribes so the
    // advertised event_cursor and hello seq are observably non-zero.
    for i in 0..3u64 {
        harness.state.publish(
            "office",
            cloud_event(0, "message", json!({"text": format!("burst-{i}")})),
        );
    }
    let mut phone = harness.phone().await;
    let hello = next_frame(&mut phone).await;
    assert_eq!(hello["type"], "connection.hello");
    assert_eq!(hello["session_id"], 0);
    assert_eq!(hello["seq"], 3);
    let payload = &hello["payload"];
    assert_eq!(payload["protocol"], "kode.json/v1");
    assert_eq!(payload["protocol"], kode_protocol::PROTOCOL_NAME);
    assert_eq!(payload["protocol_generation"], kode_protocol::PROTOCOL_GENERATION);
    assert_eq!(payload["protocol_version"], 1);
    assert_eq!(payload["server_kind"], "kode-sync-server");
    assert_eq!(payload["server_version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(payload["event_cursor"], 3);
    assert_eq!(hello["seq"], payload["event_cursor"]);
    let features = payload["features"].as_array().expect("features");
    let capabilities = payload["capabilities"].as_array().expect("capabilities");
    let legacy = payload["protocol_features"].as_array().expect("protocol_features");
    for feature in [
        kode_protocol::FEATURE_STREAM_HEARTBEAT,
        kode_protocol::FEATURE_STREAM_MISSED,
        kode_protocol::FEATURE_SEQ_HISTORY,
    ] {
        assert!(features.iter().any(|v| v == feature), "missing feature {feature}");
        assert!(capabilities.iter().any(|v| v == feature), "missing capability {feature}");
        assert!(legacy.iter().any(|v| v == feature), "missing legacy feature {feature}");
    }
    // Old wire fields stay intact.
    assert_eq!(payload["device_id"], "office");
    assert_eq!(payload["bound_device_id"], "office");
    assert_eq!(payload["scopes"], json!(MONITOR_SCOPES));
    assert_eq!(payload["desktop_online"], false);
    assert_eq!(payload["event_seq"], 3);
    // Envelopes already stored before the protocol upgrade still deserialize.
    let legacy_row: CloudEnvelope = serde_json::from_value(json!({
        "session_id": 7, "ts": 1, "type": "meta", "payload": {}
    }))
    .unwrap();
    assert_eq!(legacy_row.protocol_version, "v1");
    assert_eq!(legacy_row.schema_version, 1);
    assert_eq!(legacy_row.seq, None);
    assert_eq!(legacy_row.upstream_seq, None);
}

#[tokio::test]
async fn mobile_socket_emits_stream_missed_with_snapshot_when_bus_lags() {
    let harness = MobileHarness::new(None).await;
    sync_session_snapshot(
        &harness.state,
        "office",
        "boot",
        vec![live_session(7, "live")],
    )
    .unwrap();
    let mut phone = harness.phone().await;
    let hello = next_frame(&mut phone).await;
    assert_eq!(hello["type"], "connection.hello");
    let initial_seq = hello["seq"].as_u64().unwrap();
    // Flood past the 512-item broadcast ring without reading from the phone.
    for i in 0..700u64 {
        harness.state.publish(
            "office",
            cloud_event(0, "message", json!({"text": format!("burst-{i}")})),
        );
    }
    let mut missed = None;
    for _ in 0..900 {
        let frame = next_frame(&mut phone).await;
        if frame["type"] == kode_protocol::STREAM_MISSED_EVENT {
            missed = Some(frame);
            break;
        }
    }
    let missed = missed.expect("lagged mobile subscriber must receive stream.missed");
    assert_eq!(missed["session_id"], 0);
    assert!(missed["payload"]["missed_count"].as_u64().unwrap() > 0);
    assert_eq!(missed["payload"]["reason"], "broadcast_lagged");
    let snapshot_seq = missed["payload"]["snapshot_seq"].as_u64().unwrap();
    assert!(snapshot_seq >= initial_seq + 700);
    assert_eq!(missed["seq"], snapshot_seq);
    let sessions = missed["payload"]["snapshot"]["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0]["title"], "live");
    // Late events at or below the snapshot floor are dropped; live events
    // after the resync carry a seq strictly above snapshot_seq.
    harness
        .state
        .publish("office", cloud_event(0, "message", json!({"text":"after"})));
    let after = next_frame(&mut phone).await;
    assert_eq!(after["type"], "message");
    assert_eq!(after["payload"]["text"], "after");
    assert!(after["seq"].as_u64().unwrap() > snapshot_seq);
}

#[tokio::test]
async fn mobile_socket_emits_periodic_stream_heartbeat() {
    // Production cadence is 15s; the in-process override keeps the test fast.
    let harness = MobileHarness::new(Some(60)).await;
    let mut phone = harness.phone().await;
    let hello = next_frame(&mut phone).await;
    assert_eq!(hello["type"], "connection.hello");
    for _ in 0..2 {
        let hb = next_frame(&mut phone).await;
        assert_eq!(hb["type"], kode_protocol::STREAM_HEARTBEAT_EVENT);
        assert_eq!(hb["session_id"], 0);
        assert_eq!(hb["seq"], hello["seq"]);
        assert_eq!(hb["payload"]["seq"], hello["seq"]);
        assert!(hb["payload"]["ts"].as_u64().unwrap() > 0);
        assert_eq!(hb["ts"], hb["payload"]["ts"]);
    }
}

#[tokio::test]
async fn desktop_bus_seq_reaches_mobile_as_upstream_seq() {
    let harness = MobileHarness::new(None).await;
    sync_session_snapshot(
        &harness.state,
        "office",
        "boot",
        vec![live_session(7, "live")],
    )
    .unwrap();
    let mut phone = harness.phone().await;
    let hello = next_frame(&mut phone).await;
    assert_eq!(hello["type"], "connection.hello");
    // A real desktop agent frame: `AgentEnvelope.seq` is the local bus cursor.
    let frame: AgentFrame = serde_json::from_value(json!({
        "type": "event",
        "boot_id": "boot",
        "local_session_id": 7,
        "event": {
            "protocol_version": "v1", "schema_version": 1, "seq": 91,
            "session_id": 7, "ts": 42, "type": "message",
            "payload": {"role":"assistant","text":"from desktop"}
        }
    }))
    .unwrap();
    let (tx, _rx) = mpsc::unbounded_channel();
    handle_agent_frame(&harness.state, "office", frame, &tx).unwrap();
    let mirrored = next_frame(&mut phone).await;
    assert_eq!(mirrored["type"], "message");
    assert_eq!(mirrored["payload"]["text"], "from desktop");
    assert_eq!(mirrored["upstream_seq"], 91);
    assert!(mirrored["seq"].as_u64().unwrap() > hello["seq"].as_u64().unwrap());
    let cloud_id: i64 = harness
        .state
        .inner
        .db
        .lock()
        .query_row("SELECT id FROM sessions", [], |row| row.get(0))
        .unwrap();
    let history = query_history(&harness.state.inner.db.lock(), cloud_id, 0, 100, None).unwrap();
    assert_eq!(history[0]["upstream_seq"], 91);
    assert!(history[0]["seq"].is_null(), "stored rows keep the old wire shape");
}

#[tokio::test]
async fn peer_link_forwards_opaque_frames_only_between_declared_online_workers() {
    let dir = tempfile::tempdir().unwrap();
    let state = ServerState::open(ServerConfig {
        database_path: dir.path().join("sync.db"),
        public_url: "https://sync.example.com".into(),
    })
    .unwrap();
    let mut senders = HashMap::new();
    let mut channels = HashMap::new();
    for worker in ["office", "home", "legacy"] {
        let (tx, rx) = mpsc::unbounded_channel();
        state.inner.agents.lock().insert(
            worker.into(),
            AgentConnection {
                connection_id: worker.into(),
                tx: tx.clone(),
                kode_version: None,
                os: None,
                arch: None,
                capabilities: Vec::new(),
                sync_enabled: false,
                peer_link: false,
                messaging_node_id: None,
                peer_rate: Default::default(),
            },
        );
        senders.insert(worker, tx);
        channels.insert(worker, rx);
    }
    let hello = |node: Option<&str>, capabilities: Vec<String>| AgentFrame::Hello {
        boot_id: "boot".into(),
        sessions: vec![],
        kode_version: None,
        os: None,
        arch: None,
        capabilities,
        messaging_node_id: node.map(str::to_owned),
    };
    let link = vec![kode_relay_protocol::FEATURE_PEER_LINK.to_string()];
    let tx = |name: &str| senders[name].clone();
    handle_agent_frame(&state, "office", hello(Some("node-office"), link.clone()), &tx("office")).unwrap();
    handle_agent_frame(&state, "home", hello(Some("node-home"), link.clone()), &tx("home")).unwrap();
    handle_agent_frame(&state, "legacy", hello(None, vec!["inventory.v1".into()]), &tx("legacy")).unwrap();
    let drain = |rx: &mut mpsc::UnboundedReceiver<ServerFrame>| {
        let mut out = Vec::new();
        while let Ok(frame) = rx.try_recv() {
            out.push(frame);
        }
        out
    };
    // `home` learned `office` from the roster; `office` learned `home` by presence.
    let home = drain(&mut channels.get_mut("home").unwrap());
    assert!(home.iter().any(|f| matches!(f, ServerFrame::PeerState { device, online: true, messaging_node_id }
        if device == "office" && messaging_node_id.as_deref() == Some("node-office"))));
    let office = drain(&mut channels.get_mut("office").unwrap());
    assert!(office.iter().any(|f| matches!(f, ServerFrame::PeerState { device, online: true, .. } if device == "home")));
    assert!(drain(&mut channels.get_mut("legacy").unwrap()).is_empty(), "undeclared workers get no presence");

    let frame = |to: &str, data: Value| AgentFrame::PeerFrame { to_device: to.into(), channel: "m.1".into(), seq: 4, data };
    handle_agent_frame(&state, "office", frame("home", json!("opaque")), &tx("office")).unwrap();
    assert!(matches!(drain(&mut channels.get_mut("home").unwrap()).as_slice(),
        [ServerFrame::PeerFrame { from_device, channel, seq: 4, data }] if from_device == "office" && channel == "m.1" && data == "opaque"));

    handle_agent_frame(&state, "office", frame("legacy", json!("x")), &tx("office")).unwrap();
    assert!(matches!(drain(&mut channels.get_mut("office").unwrap()).as_slice(),
        [ServerFrame::PeerUnsupported { to_device, seq: 4, .. }] if to_device == "legacy"));
    assert!(drain(&mut channels.get_mut("legacy").unwrap()).is_empty());

    let oversized = json!("x".repeat(kode_relay_protocol::MAX_PEER_FRAME_BYTES));
    handle_agent_frame(&state, "office", frame("home", oversized), &tx("office")).unwrap();
    handle_agent_frame(&state, "legacy", frame("home", json!("x")), &tx("legacy")).unwrap();
    assert!(drain(&mut channels.get_mut("home").unwrap()).is_empty(), "oversized and undeclared senders are dropped");

    // Withdrawing the capability reads as offline to the remaining peers.
    handle_agent_frame(&state, "home", hello(Some("node-home"), vec![]), &tx("home")).unwrap();
    assert!(drain(&mut channels.get_mut("office").unwrap()).iter().any(|f|
        matches!(f, ServerFrame::PeerState { device, online: false, .. } if device == "home")));
}
