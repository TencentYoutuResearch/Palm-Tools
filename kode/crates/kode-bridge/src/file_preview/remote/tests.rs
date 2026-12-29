use super::*;
use crate::{
    messaging::{Config, Hub, Peer},
    mobile_setup::execute_hosted,
};
use kode_relay_protocol::{IMAGE_CHUNK_BYTES, SETUP_KIND_FILE_PREVIEW, SETUP_KIND_IMAGE};
use std::fs;

fn peer(node: &str, url: Option<String>) -> Peer {
    Peer {
        node_id: node.into(),
        link_token: "test-peer-link-01234567890123456789".into(),
        url,
        ssh: None,
    }
}

#[tokio::test]
async fn paired_bridge_serves_mobile_file_operations_in_target_namespace() {
    let tmp = tempfile::tempdir().unwrap();
    let workspace = tmp.path().join("workspace");
    fs::create_dir(&workspace).unwrap();
    let name = "中文 #1 & x=y.md";
    fs::write(workspace.join(name), "remote!").unwrap();
    fs::write(workspace.join("photo.png"), b"png").unwrap();
    fs::write(workspace.join("large.bin"), vec![1; IMAGE_CHUNK_BYTES + 5]).unwrap();
    let target = crate::build_test_ctx(Default::default(), "target-owner".into());
    let _target_hub = Hub::open(
        Config {
            node_id: "linux".into(),
            database: tmp.path().join("linux.sqlite"),
            peers: vec![peer("desktop", None)],
        },
        &target,
    )
    .unwrap();
    let published = target
        .runtimes
        .publish(
            &target,
            serde_json::from_value(json!({
                "runtime":"dsh","boot_id":"test","sessions":[
                    {"session_id":"execution","dto":{"cwd":workspace,"status":"idle"}}
                ]
            }))
            .unwrap(),
        )
        .unwrap();
    let target_id = published["sessions"][0]["id"].as_u64().unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let router = crate::build_router(target);
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let ctx = crate::build_test_ctx(Default::default(), "desktop-owner".into());
    let _hub = Hub::open(
        Config {
            node_id: "desktop".into(),
            database: tmp.path().join("desktop.sqlite"),
            peers: vec![peer("linux", Some(url)), peer("offline", None)],
        },
        &ctx,
    )
    .unwrap();
    let published = ctx.runtimes.publish(&ctx, serde_json::from_value(json!({
        "runtime":"dsh","boot_id":"test","sessions":[
            {"session_id":"collision","dto":{"cwd":tmp.path(),"status":"idle"}},
            {"session_id":"linux:execution","dto":{"cwd":tmp.path(),"node_id":"linux","status":"idle"}}
        ]
    })).unwrap()).unwrap();
    let id = published["sessions"][1]["id"].as_u64().unwrap();
    assert_ne!(id, target_id);
    let read = |mut payload: Value| {
        payload["local_session_id"] = json!(id);
        execute_hosted(ctx.clone(), SETUP_KIND_FILE_PREVIEW, payload)
    };
    let (status, part) = read(json!({"path":name,"offset":2})).await;
    assert_eq!(status, 200, "{part}");
    assert_eq!(part["data"], "bW90ZSE=");
    let (_, stat) = read(json!({"path":name,"operation":"stat"})).await;
    assert_eq!(stat["size"], 7);
    let (_, list) = read(json!({"path":".","operation":"list"})).await;
    assert_eq!(list["entries"].as_array().unwrap().len(), 3);
    let (_, media) = read(json!({"path":"photo.png","media":true})).await;
    assert_eq!(media["mime"], "image/png");
    let (status, metadata) = read(json!({"path":"photo.png","media":true,"stat_only":true})).await;
    assert_eq!(status, 200, "{metadata}");
    assert_eq!(metadata["size"], 3);
    assert!(metadata.get("data").is_none());
    let (status, limited) = read(json!({"path":"photo.png","media":true,"offset":1,"chunk_limit":1})).await;
    assert_eq!(status, 200, "{limited}");
    assert_eq!(limited["data"], "bg==");
    assert_eq!(limited["mtime"], metadata["mtime"]);
    let (_, download) =
        read(json!({"path":"large.bin","operation":"download","offset":IMAGE_CHUNK_BYTES})).await;
    assert_eq!(download["data"], "AQEBAQE=");
    let archive_id = uuid::Uuid::new_v4().to_string();
    let archive = |offset| {
        read(json!({"path":".","operation":"archive","archive_id":archive_id,"offset":offset}))
    };
    let (status, first) = archive(0).await;
    assert_eq!(status, 200);
    assert_eq!(first["complete"], false);
    let (_, last) = archive(IMAGE_CHUNK_BYTES).await;
    assert_eq!(last["size"], first["size"]);
    assert_eq!(last["complete"], true);
    assert_eq!(read(json!({"path":"../escape.md"})).await.0, 403);
    assert_eq!(read(json!({"path":name,"local_only":true})).await.0, 409);
    assert_eq!(read(json!({"path":name,"node_id":"desktop"})).await.0, 409);
    let direct = |node| {
        execute_hosted(
            ctx.clone(),
            SETUP_KIND_FILE_PREVIEW,
            json!({"node_id":node,"local_session_id":target_id,"path":name}),
        )
    };
    assert_eq!(direct("linux").await.0, 200);
    assert_eq!(direct("offline").await.0, 503);
    assert_eq!(direct("unknown").await.0, 404);
    let image = session_images::from_base64("image/png", "YWJj").unwrap();
    let (status, chunk) = execute_hosted(
        ctx,
        SETUP_KIND_IMAGE,
        json!({"node_id":"linux","id":image["id"],"offset":1}),
    )
    .await;
    assert_eq!(status, 200, "{chunk}");
    assert_eq!(chunk["data"], "YmM=");
    task.abort();
}

#[tokio::test]
async fn mirrored_image_cache_miss_uses_published_origin_not_local_paths() {
    use axum::{routing::get, Json, Router};
    let tmp = tempfile::tempdir().unwrap();
    let id = uuid::Uuid::new_v4().simple().to_string();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let reply =
        json!({"id":id,"offset":2,"size":3,"data":"Yw==","complete":true,"mime":"image/png"});
    let router = Router::new()
        .route(
            &format!("/api/v1/images/{id}"),
            get(move || async move { Json(reply) }),
        )
        .route(
            "/api/v1/sessions/42/fs-download",
            get(|| async { vec![0u8; 8] }),
        );
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let ctx = crate::build_test_ctx(Default::default(), "desktop".into());
    let _hub = Hub::open(
        Config {
            node_id: "desktop".into(),
            database: tmp.path().join("desktop.sqlite"),
            peers: vec![peer("linux", Some(url))],
        },
        &ctx,
    )
    .unwrap();
    fs::write(tmp.path().join("collision.png"), b"\x89PNG\r\n\x1a\nlocal").unwrap();
    let mut input = serde_json::from_value(json!({
        "runtime":"dsh","boot_id":"test","sessions":[
            {"session_id":"mirror","dto":{"node_id":"linux","cwd":tmp.path(),"status":"idle"},
             "events":[{"key":"picture","kind":"message","payload":{
                "role":"assistant","text":"![x](collision.png)","images":[{"id":id,"mime":"image/png","size":3}]
             }}]}
        ]
    })).unwrap();
    session_images::project_dsh_images(&ctx, &mut input);
    assert_eq!(
        input.sessions[0].events[0].payload["images"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    ctx.runtimes.publish(&ctx, input).unwrap();
    let (status, error) = file(
        &ctx,
        json!({
            "node_id":"linux","local_session_id":42,"path":"test.bin","operation":"download"
        }),
    )
    .await;
    assert_eq!(status, 501);
    assert!(error["detail"].as_str().unwrap().contains("update"));
    let (status, body) =
        execute_hosted(ctx.clone(), SETUP_KIND_IMAGE, json!({"id":id,"offset":2})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["data"], "Yw==");
    assert_eq!(image(&ctx, json!({"id":id,"local_only":true})).await.0, 404);
    assert_eq!(
        image(&ctx, json!({"id":"../bad","node_id":"linux"}))
            .await
            .0,
        400
    );
    task.abort();
}
