//! Owner-only graph opt-in on the existing facts route.
use super::*;
use kode_memory::{Kind, MemoryStore, Scope};

#[tokio::test]
async fn memory_graph_expands_only_the_owner_page_and_respects_search() {
    let server = server("graph-memory", vec![]).await;
    let root = server._root.path().join("test-vault");
    let mut store = MemoryStore::open(&root).unwrap();
    let retired = store
        .write_for_test(
            "owner",
            None,
            Scope::Shared,
            "Orchard archive",
            vec![],
            None,
        )
        .unwrap();
    store.deprecate(&retired, "No longer current").unwrap();
    for i in 0..100 {
        store
            .write_for_test(
                "owner",
                None,
                Scope::Shared,
                &format!("Extra note {i}"),
                vec![],
                None,
            )
            .unwrap();
    }
    let a = store
        .write_for_test(
            "owner",
            None,
            Scope::Shared,
            "Orchard grafting",
            vec![],
            None,
        )
        .unwrap();
    let b = store
        .write_for_test_full(
            "owner",
            None,
            Scope::Shared,
            "Orchard pruning",
            vec![],
            None,
            Kind::Recipe,
            None,
            vec!["src/**".into()],
            vec![a.clone()],
        )
        .unwrap();
    store.reconcile().unwrap();
    *server.hub.memory.lock() = Some(Arc::new(crate::MemoryHandle {
        store: tokio::sync::Mutex::new(store),
        budget: tokio::sync::Mutex::new(kode_memory::BudgetStore::open(&root).unwrap()),
        root,
    }));
    let agent = register(&server, "memory-agent").await;
    let http = reqwest::Client::new();
    let url = format!("{}/api/v1/messaging/memory/facts", server.url);
    let denied = http
        .get(format!("{url}?graph=1&limit=1000"))
        .bearer_auth(&agent.owner_token)
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), 403);

    let get = |query: &str| {
        let req = http.get(format!("{url}?{query}")).bearer_auth("admin-test");
        async move {
            req.send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()
        }
    };
    let list = get("limit=1000").await;
    assert_eq!(list["facts"].as_array().unwrap().len(), 100);
    assert_eq!(list["truncated"], true);
    let graph = get("graph=1&limit=1000").await;
    let pending: Value = http
        .get(format!("{}/api/v1/messaging/memory/pending", server.url))
        .bearer_auth("admin-test")
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let visible = graph["facts"].as_array().unwrap();
    assert_eq!(visible.len(), 102);
    assert!(visible.iter().all(|fact| fact["id"] != retired));
    assert_eq!(pending["stats"]["active_facts"], visible.len());
    assert_eq!(pending["stats"]["facts"], 103);
    assert_eq!(graph["total"], pending["stats"]["facts"]);
    assert_eq!(graph["truncated"], false);
    assert_eq!(graph["scopes"], json!(["shared"]));
    assert!(graph["scope_subjects"]["shared"].is_object());
    let expected = json!([{"source": (&a).min(&b), "target": (&a).max(&b), "kind": "related"}]);
    assert_eq!(graph["edges"], expected);
    let search = get("q=orchard&scope=shared").await;
    assert_eq!(search["facts"].as_array().unwrap().len(), 2);
    assert_eq!(search["edges"], graph["edges"]);
    assert_eq!(search["truncated"], false);
    let selected = get("graph=1&q=pruning&scope=shared").await;
    assert_eq!(selected["facts"][0]["id"], b);
    assert_eq!(selected["facts"][0]["applies_to"], json!(["src/**"]));
    assert_eq!(selected["facts"][0]["body"], "Orchard pruning");
    assert_eq!(selected["edges"], json!([]));
}
