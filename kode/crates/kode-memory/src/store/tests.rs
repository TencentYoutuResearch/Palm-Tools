use super::*;
use tempfile::TempDir;

fn relation_hit(id: &str, score: f32, tags: &[&str]) -> SearchHit {
    SearchHit {
        id: id.to_string(),
        author: "test".into(),
        scope: "shared".into(),
        created: "2026-07-24T00:00:00Z".into(),
        confidence: 0.8,
        tags: tags.iter().map(|tag| (*tag).to_string()).collect(),
        snippet: String::new(),
        score,
        kind: "gotcha".into(),
        subsystem: None,
        title: None,
        recall_count: 0,
        relations: vec![],
        staged: false,
    }
}

#[test]
fn auto_related_requires_strong_similarity_or_common_tag() {
    let hits = vec![
        relation_hit("strong", 0.69, &[]),
        relation_hit("tagged", 0.61, &["memory"]),
        relation_hit("weak", 0.61, &["gui"]),
        relation_hit("too-weak", 0.59, &["memory"]),
    ];

    assert_eq!(
        select_auto_related(&hits, &["Memory".into()]),
        vec!["strong", "tagged"]
    );
}

#[test]
fn auto_related_is_limited_to_three_candidates() {
    let hits = vec![
        relation_hit("a", 0.70, &[]),
        relation_hit("b", 0.70, &[]),
        relation_hit("c", 0.70, &[]),
        relation_hit("d", 0.70, &[]),
    ];

    assert_eq!(select_auto_related(&hits, &[]), vec!["a", "b", "c"]);
}

#[test]
fn write_for_test_then_read_roundtrip() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let id = store
        .write_for_test(
            "test",
            None,
            Scope::Shared,
            "PtyHost::kill 必须用 clone_killer。",
            vec!["pty".into(), "deadlock".into()],
            Some(0.95),
        )
        .unwrap();
    let f = store.read(&id).unwrap();
    assert_eq!(f.meta.id, id);
    assert!(f.body.contains("clone_killer"));
    assert_eq!(f.meta.confidence, 0.95);
    assert!(tmp
        .path()
        .join("vault")
        .join("facts")
        .join(format!("{}.md", id))
        .exists());
}

#[test]
fn search_finds_by_keyword_cn_and_en() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    store
        .write_for_test(
            "a",
            None,
            Scope::Shared,
            "PtyHost kill clone_killer 防死锁",
            vec![],
            None,
        )
        .unwrap();
    store
        .write_for_test(
            "b",
            None,
            Scope::Shared,
            "完全无关的另一条记录",
            vec![],
            None,
        )
        .unwrap();

    let hits = store.search("clone_killer", None, 10, false).unwrap();
    assert!(!hits.is_empty(), "should find by english keyword");

    let hits = store.search("防死锁", None, 10, false).unwrap();
    assert!(
        !hits.is_empty(),
        "should find by cjk keyword (trigram needs >=3 chars)"
    );
}

#[test]
fn propose_writes_to_pending_not_facts() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let r = store
        .propose(
            "codebuddy",
            None,
            Scope::Shared,
            "新发现:某场景 ABC 必须先做 X 再做 Y",
            vec!["arch".into()],
            None,
            Some(0.9),
            Some("调试 PR #42 时发现".into()),
            false,
            None,
            None,
        )
        .unwrap();
    let id = match r {
        ProposeResult::Accepted { id } => id,
        other => panic!("expected accepted, got {:?}", other),
    };
    // pending 有
    assert!(pending_path(tmp.path(), &id).exists());
    // facts 没
    assert!(!fact_path(tmp.path(), &id, None).exists());
    // search 找不到(未审)
    let hits = store.search("ABC 必须先做 X", None, 10, false).unwrap();
    assert!(!hits.iter().any(|h| h.id == id));
}

#[test]
fn approve_moves_pending_to_facts_and_indexes() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let r = store
        .propose(
            "codebuddy",
            None,
            Scope::Shared,
            "PtyHost::kill 必须用 clone_killer 拿独立 kill 句柄",
            vec!["pty".into()],
            None,
            None,
            None,
            false,
            None,
            None,
        )
        .unwrap();
    let id = match r {
        ProposeResult::Accepted { id } => id,
        _ => panic!(),
    };
    let outcome = store.review(&id, Verdict::Approve).unwrap();
    assert_eq!(outcome, ReviewOutcome::Approved);

    // 文件挪了位置
    assert!(!pending_path(tmp.path(), &id).exists());
    assert!(fact_path(tmp.path(), &id, Some("pty")).exists());

    // 索引建立,可被搜到
    let hits = store.search("clone_killer", None, 10, false).unwrap();
    assert!(hits.iter().any(|h| h.id == id));
}

#[test]
fn propose_without_title_derives_slug_title_from_tags() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let r = store
        .propose(
            "codex",
            None,
            Scope::Project("kode".into()),
            "i18n for kode should use shared message resources",
            vec![
                "i18n".into(),
                "gui".into(),
                "specops".into(),
                "memory".into(),
            ],
            None,
            None,
            None,
            false,
            Some(Kind::Invariant),
            None,
        )
        .unwrap();
    let id = match r {
        ProposeResult::Accepted { id } => id,
        other => panic!("expected accepted, got {:?}", other),
    };

    let pending = store.read_pending(&id).unwrap();
    assert_eq!(
        pending.meta.title.as_deref(),
        Some("i18n gui specops memory")
    );

    store.review(&id, Verdict::Approve).unwrap();
    assert!(fact_path(tmp.path(), &id, Some("i18n gui specops memory")).exists());

    let hits = store
        .search("shared message resources", None, 10, false)
        .unwrap();
    let hit = hits
        .iter()
        .find(|h| h.id == id)
        .expect("approved fact should be searchable");
    assert_eq!(hit.title.as_deref(), Some("i18n gui specops memory"));

    let short_hits = store.search("gui", None, 10, false).unwrap();
    let short_hit = short_hits
        .iter()
        .find(|h| h.id == id)
        .expect("approved fact should be searchable through short-query fallback");
    assert_eq!(short_hit.title.as_deref(), Some("i18n gui specops memory"));
}

#[test]
fn reject_moves_to_archive_not_indexed() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let r = store
        .propose(
            "codebuddy",
            None,
            Scope::Shared,
            "我觉得用户喜欢蓝色主题",
            vec!["pref".into()],
            None,
            None,
            Some("agent 主观判断".into()),
            false,
            None,
            None,
        )
        .unwrap();
    let id = match r {
        ProposeResult::Accepted { id } => id,
        _ => panic!(),
    };
    let outcome = store
        .review(
            &id,
            Verdict::Reject {
                reason: "用户偏好不归 memory 管".into(),
            },
        )
        .unwrap();
    assert_eq!(outcome, ReviewOutcome::Rejected);
    assert!(tmp
        .path()
        .join(".kode")
        .join("archive")
        .join("rejected")
        .join(format!("{}.md", id))
        .exists());
}

#[test]
fn duplicate_detected_when_proposing_similar() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    store
        .write_for_test(
            "u",
            None,
            Scope::Shared,
            "PtyHost::kill 必须用 clone_killer 拿独立 kill 句柄",
            vec![],
            None,
        )
        .unwrap();
    // A. 完全相同(只换大小写 / 多空格)→ 必判 dup
    let r = store
        .propose(
            "codebuddy",
            None,
            Scope::Shared,
            "  PtyHost::kill 必须用  clone_killer 拿独立 kill 句柄  ",
            vec![],
            None,
            None,
            None,
            false,
            None,
            None,
        )
        .unwrap();
    match r {
        ProposeResult::Duplicate(info) => {
            assert!(
                (info.similarity - 1.0).abs() < 1e-3,
                "exact match should be 1.0"
            );
        }
        other => panic!("expected exact duplicate, got {:?}", other),
    }

    // B. 完全不同的内容应该 accept
    let r = store
        .propose(
            "codebuddy",
            None,
            Scope::Shared,
            "GUI 用 tauri::ipc::Channel 传字节,不要走 emit",
            vec![],
            None,
            None,
            None,
            false,
            None,
            None,
        )
        .unwrap();
    assert!(matches!(r, ProposeResult::Accepted { .. }));
}

#[test]
fn body_too_long_rejected_at_propose() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let body = "x".repeat(MAX_BODY_LEN + 1);
    let r = store
        .propose(
            "agent",
            None,
            Scope::Shared,
            &body,
            vec![],
            None,
            None,
            None,
            false,
            None,
            None,
        )
        .unwrap();
    assert!(matches!(r, ProposeResult::BodyTooLong { .. }));
}

#[test]
fn supersedes_marks_old_deprecated_via_approve() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let old = store
        .write_for_test(
            "u",
            None,
            Scope::Shared,
            "用 mutex<child> 同时给 reaper 和 killer",
            vec!["pty".into()],
            None,
        )
        .unwrap();
    let r = store
        .propose(
            "codebuddy",
            None,
            Scope::Shared,
            "改用 clone_killer 拿独立 kill 句柄",
            vec!["pty".into()],
            Some(old.clone()),
            None,
            None,
            false,
            None,
            None,
        )
        .unwrap();
    let new_id = match r {
        ProposeResult::Accepted { id } => id,
        _ => panic!(),
    };
    store.review(&new_id, Verdict::Approve).unwrap();
    let hits = store
        .search("mutex OR clone_killer", None, 10, false)
        .unwrap();
    assert!(!hits.iter().any(|h| h.id == old), "old should be filtered");
    let hits2 = store
        .search("mutex OR clone_killer", None, 10, true)
        .unwrap();
    assert!(
        hits2.iter().any(|h| h.id == old),
        "old should appear when including deprecated"
    );
}

#[test]
fn reconcile_rebuilds_index_after_db_loss() {
    let tmp = TempDir::new().unwrap();
    let id;
    {
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        id = store
            .write_for_test(
                "u",
                None,
                Scope::Shared,
                "唯一关键词 reconciletest",
                vec![],
                None,
            )
            .unwrap();
    }
    // 删 SQLite,重新打开应能从 vault/facts/ 重建
    std::fs::remove_file(tmp.path().join(".kode").join("index.sqlite")).unwrap();
    let store = MemoryStore::open(tmp.path()).unwrap();
    let hits = store.search("reconciletest", None, 10, false).unwrap();
    assert!(
        hits.iter().any(|h| h.id == id),
        "reconcile should rebuild index"
    );
}

#[test]
fn list_pending_sorted_by_created() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    for i in 0..3 {
        store
            .propose(
                "a",
                None,
                Scope::Shared,
                &format!("候选 #{} 待审核", i),
                vec![],
                None,
                None,
                None,
                false,
                None,
                None,
            )
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1100)); // 跨 1 秒,RFC3339 精度
    }
    let p = store.list_pending().unwrap();
    assert_eq!(p.len(), 3);
    for w in p.windows(2) {
        assert!(w[0].meta.created <= w[1].meta.created);
    }
}

#[test]
fn search_filter_by_kind() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let _gotcha = store
        .write_for_test_full(
            "a",
            None,
            Scope::Shared,
            "PtyHost kill 死锁 gotcha",
            vec![],
            None,
            Kind::Gotcha,
            None,
            vec![],
            vec![],
        )
        .unwrap();
    let dead = store
        .write_for_test_full(
            "a",
            None,
            Scope::Shared,
            "PtyHost kill 用 Mutex<Child> 已知失败",
            vec![],
            None,
            Kind::DeadEnd,
            None,
            vec![],
            vec![],
        )
        .unwrap();

    // 不过滤:两条都召回
    let all = store.search("PtyHost", None, 10, false).unwrap();
    assert_eq!(all.len(), 2);

    // 仅 dead_end:只一条
    let only_dead = store
        .search_filtered(
            "PtyHost",
            10,
            &SearchFilter {
                kinds: vec![Kind::DeadEnd],
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(only_dead.len(), 1);
    assert_eq!(only_dead[0].id, dead);
    assert_eq!(only_dead[0].kind, "dead_end");
}

#[test]
fn propose_respects_kind_arg() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    // 显式传 invariant
    store
        .propose(
            "codebuddy",
            None,
            Scope::Shared,
            "外层 kode 绝不能进 alt-screen",
            vec![],
            None,
            None,
            None,
            false,
            Some(Kind::Invariant),
            None,
        )
        .unwrap();
    // 不传 kind → 回落 gotcha
    store
        .propose(
            "codebuddy",
            None,
            Scope::Shared,
            "另一条不同的结论防止查重",
            vec![],
            None,
            None,
            None,
            false,
            None,
            None,
        )
        .unwrap();
    let pending = store.list_pending().unwrap();
    let inv = pending
        .iter()
        .find(|p| p.meta.kind == Kind::Invariant)
        .expect("invariant fact should exist");
    assert_eq!(inv.meta.kind, Kind::Invariant);
    let got = pending
        .iter()
        .find(|p| p.body.contains("查重"))
        .expect("default-kind fact should exist");
    assert_eq!(got.meta.kind, Kind::Gotcha);
}

#[test]
fn distinct_scopes_dedups_and_sorts() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    for sc in [
        Scope::Project("kode".into()),
        Scope::Project("kode".into()),
        Scope::Shared,
        Scope::Project("aaa".into()),
    ] {
        store
            .write_for_test_full(
                "a",
                None,
                sc,
                &format!("body {}", ulid::Ulid::new()),
                vec![],
                None,
                Kind::default(),
                None,
                vec![],
                vec![],
            )
            .unwrap();
    }
    let scopes = store.distinct_scopes().unwrap();
    assert_eq!(scopes, vec!["project:aaa", "project:kode", "shared"]);
}

#[test]
fn search_filter_by_subsystem() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let pty_id = store
        .write_for_test_full(
            "a",
            None,
            Scope::Shared,
            "记录 A 关于 deadlock",
            vec![],
            None,
            Kind::default(),
            Some("pty".into()),
            vec![],
            vec![],
        )
        .unwrap();
    let _gui_id = store
        .write_for_test_full(
            "a",
            None,
            Scope::Shared,
            "记录 B 也讲 deadlock",
            vec![],
            None,
            Kind::default(),
            Some("gui".into()),
            vec![],
            vec![],
        )
        .unwrap();

    let pty_only = store
        .search_filtered(
            "deadlock",
            10,
            &SearchFilter {
                subsystem: Some("pty"),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(pty_only.len(), 1);
    assert_eq!(pty_only[0].id, pty_id);
    assert_eq!(pty_only[0].subsystem.as_deref(), Some("pty"));
}

#[test]
fn legacy_v0_db_alters_in_place() {
    // 模拟 v0 schema 的 SQLite(无 kind / subsystem / applies_to / links 列),
    // open() 应自动 ALTER 加列,write_for_test_full 不报错。
    let tmp = TempDir::new().unwrap();
    std::fs::create_dir_all(tmp.path().join(".kode")).unwrap();
    let db = tmp.path().join(".kode").join("index.sqlite");
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE facts (
                id TEXT PRIMARY KEY, author TEXT NOT NULL, session TEXT,
                scope TEXT NOT NULL, created TEXT NOT NULL, created_ts INTEGER NOT NULL,
                confidence REAL NOT NULL, tags TEXT NOT NULL, supersedes TEXT,
                ttl_days INTEGER, deprecated INTEGER NOT NULL DEFAULT 0,
                body TEXT NOT NULL
            );
            CREATE VIRTUAL TABLE facts_fts USING fts5(id UNINDEXED, body, tags, tokenize='trigram');
            "#,
        ).unwrap();
    }
    // 老 vault 也得在(否则 migrate 不触发,且 open 自己会建 vault)
    std::fs::create_dir_all(tmp.path().join("vault").join("facts")).unwrap();

    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let id = store
        .write_for_test_full(
            "a",
            None,
            Scope::Shared,
            "v0 db 测试",
            vec![],
            None,
            Kind::DeadEnd,
            Some("pty".into()),
            vec![],
            vec![],
        )
        .unwrap();
    let f = store.read(&id).unwrap();
    assert_eq!(f.meta.kind, Kind::DeadEnd);
    assert_eq!(f.meta.subsystem.as_deref(), Some("pty"));
}

// ─── Phase 10.10/10.12/10.13 新测试 ─────────────────────────────────────

#[test]
fn links_table_written_on_commit_and_backlinks_query() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    // 先有 A
    let a = store
        .write_for_test("u", None, Scope::Shared, "fact A 主题", vec![], None)
        .unwrap();
    // 再 propose B,带 supersedes=A
    let r = store
        .propose(
            "codebuddy",
            None,
            Scope::Shared,
            "fact B 替代 A 的内容是不一样的",
            vec![],
            Some(a.clone()),
            None,
            None,
            false,
            None,
            None,
        )
        .unwrap();
    let b = match r {
        ProposeResult::Accepted { id } => id,
        _ => panic!(),
    };
    store.review(&b, Verdict::Approve).unwrap();

    // A 的反链应包含 B(kind=supersedes)
    let bls = store.backlinks(&a).unwrap();
    // 注意:supersedes 让 A deprecated=1,backlinks() 只列非 deprecated 的 src,所以 B(active)能入
    assert!(
        bls.iter().any(|b| b.kind == "supersedes"),
        "expected supersedes backlink, got {:?}",
        bls
    );
    let from_new = store.relations(&b, 10).unwrap();
    assert!(from_new
        .iter()
        .any(|r| { r.id == a && r.kind == "supersedes" && r.direction == "outgoing" }));
    let from_old = store.relations(&a, 10).unwrap();
    assert!(from_old
        .iter()
        .any(|r| { r.id == b && r.kind == "supersedes" && r.direction == "incoming" }));
}

#[test]
fn related_and_contradicts_built_via_edit_then_approve() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let a = store
        .write_for_test(
            "u",
            None,
            Scope::Shared,
            "锚点 fact A 不一样的内容",
            vec![],
            None,
        )
        .unwrap();
    let c = store
        .write_for_test(
            "u",
            None,
            Scope::Shared,
            "锚点 fact C 又不一样的内容",
            vec![],
            None,
        )
        .unwrap();

    // 提议 B
    let r = store
        .propose(
            "codebuddy",
            None,
            Scope::Shared,
            "B 想 link 到 A 与 contradict C 的内容",
            vec![],
            None,
            None,
            None,
            false,
            None,
            None,
        )
        .unwrap();
    let b = match r {
        ProposeResult::Accepted { id } => id,
        _ => panic!(),
    };
    // edit-then-approve 时补 related/contradicts
    store
        .review(
            &b,
            Verdict::EditThenApprove {
                body: None,
                tags: None,
                scope: None,
                confidence: None,
                related: Some(vec![a.clone()]),
                contradicts: Some(vec![c.clone()]),
                title: None,
            },
        )
        .unwrap();

    // B 的反链:A 应有一条 related 反链(指向 A,src 是 B)
    let a_bls = store.backlinks(&a).unwrap();
    assert!(a_bls.iter().any(|x| x.id == b && x.kind == "related"));
    let c_bls = store.backlinks(&c).unwrap();
    assert!(c_bls.iter().any(|x| x.id == b && x.kind == "contradicts"));

    for anchor in [&a, &b] {
        let graph = store.relations(anchor, 10).unwrap();
        let peer = if anchor == &a { &b } else { &a };
        assert!(graph
            .iter()
            .any(|r| { &r.id == peer && r.kind == "related" && r.direction == "symmetric" }));
    }
    for anchor in [&c, &b] {
        let graph = store.relations(anchor, 10).unwrap();
        let peer = if anchor == &c { &b } else { &c };
        assert!(graph.iter().any(|r| {
            &r.id == peer && r.kind == "contradicts" && r.direction == "symmetric"
        }));
    }
}

#[test]
fn proposal_relations_validate_scope_active_conflicts_dispute_and_supersedes() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let project = Scope::Project("desk".into());
    let foreign = Scope::Project("other".into());

    let active_peer = store
        .write_for_test(
            "owner",
            None,
            project.clone(),
            "Always flush terminal buffer before window resize.",
            vec![],
            Some(0.9),
        )
        .unwrap();
    let second_peer = store
        .write_for_test(
            "owner",
            None,
            project.clone(),
            "Defer terminal buffer flush during rapid resize drag.",
            vec![],
            Some(0.9),
        )
        .unwrap();
    let deprecated_peer = store
        .write_for_test(
            "owner",
            None,
            project.clone(),
            "Deprecated legacy terminal rule.",
            vec![],
            Some(0.9),
        )
        .unwrap();
    store.deprecate(&deprecated_peer, "obsolete").unwrap();
    let foreign_peer = store
        .write_for_test(
            "owner",
            None,
            foreign,
            "Foreign scope terminal rule.",
            vec![],
            Some(0.9),
        )
        .unwrap();

    let submit = |store: &mut MemoryStore,
                  body: &str,
                  supersedes: Option<String>,
                  related: Vec<String>,
                  contradicts: Vec<String>,
                  trigger: Trigger| {
        let quote = trigger.user_sourced().then(|| body.to_owned());
        let topic_key = trigger.user_sourced().then(|| "resize-flush".to_owned());
        store.propose_with_signal(
            "bot:helper",
            Some("session-rel"),
            project.clone(),
            body,
            vec![],
            supersedes,
            Some(0.9),
            None,
            false,
            Some(Kind::Invariant),
            None,
            ProposalDetails {
                related,
                contradicts,
                ..Default::default()
            },
            Signal {
                trigger,
                topic_key,
                quote,
                ..Default::default()
            },
        )
    };

    // 1) Cross-scope, deprecated, or non-existent relation target is rejected.
    for bad_target in [
        foreign_peer,
        deprecated_peer,
        "01NONEXISTENT1234567890123".to_owned(),
    ] {
        let err_rel = submit(
            &mut store,
            "Distinct proposal checking related target.",
            None,
            vec![bad_target.clone()],
            vec![],
            Trigger::Agent,
        )
        .unwrap_err();
        assert!(
            err_rel
                .to_string()
                .contains("must be an active fact in the proposal scope"),
            "{err_rel}"
        );
        let err_con = submit(
            &mut store,
            "Distinct proposal checking contradicts target.",
            None,
            vec![],
            vec![bad_target],
            Trigger::Agent,
        )
        .unwrap_err();
        assert!(
            err_con
                .to_string()
                .contains("must be an active fact in the proposal scope"),
            "{err_con}"
        );
    }

    // 2) Same ID in both related and contradicts is rejected.
    let both_err = submit(
        &mut store,
        "Proposal listing peer as both related and contradicting.",
        None,
        vec![active_peer.clone()],
        vec![active_peer.clone()],
        Trigger::Agent,
    )
    .unwrap_err();
    assert!(
        both_err
            .to_string()
            .contains("cannot be both related and contradicting"),
        "{both_err}"
    );

    // 3) Explicit related or contradicts overlapping supersedes is rejected.
    for (related, contradicts) in [
        (vec![active_peer.clone()], vec![]),
        (vec![], vec![active_peer.clone()]),
    ] {
        let overlap_err = submit(
            &mut store,
            "Replacement overlapping supersedes with relation.",
            Some(active_peer.clone()),
            related,
            contradicts,
            Trigger::Agent,
        )
        .unwrap_err();
        assert!(
            overlap_err
                .to_string()
                .contains("cannot reference the supersedes target"),
            "{overlap_err}"
        );
    }
    assert!(store.list_pending().unwrap().is_empty());
    assert!(store.list_staged().unwrap().is_empty());

    // 4) Valid active same-scope `related` without dispute stages normally for an agent proposal,
    //    whereas `contradicts` triggers `dispute` and forces Tier::Review (`pending`), even for user norms!
    let staged = submit(
        &mut store,
        "Coalesce resize frames at 16ms intervals when flushing terminal output.",
        None,
        vec![active_peer.clone()],
        vec![],
        Trigger::Agent,
    )
    .unwrap();
    let ProposeResult::Staged { id: staged_id } = staged else {
        panic!("expected Staged for non-disputed agent proposal, got {staged:?}");
    };
    assert!(store
        .read(&staged_id)
        .unwrap()
        .meta
        .related
        .contains(&active_peer));

    let disputed_agent = submit(
        &mut store,
        "Never flush terminal output synchronously before resize completes.",
        None,
        vec![second_peer.clone()],
        vec![active_peer.clone()],
        Trigger::Agent,
    )
    .unwrap();
    let ProposeResult::Accepted { id: pending_id } = disputed_agent else {
        panic!("expected Accepted (pending review) when contradicts is non-empty, got {disputed_agent:?}");
    };
    let pending = store.read_pending(&pending_id).unwrap();
    assert_eq!(pending.meta.contradicts, vec![active_peer.clone()]);
    assert!(pending.meta.related.contains(&second_peer));
    assert!(!pending.meta.related.contains(&active_peer));

    let disputed_norm = submit(
        &mut store,
        "以后缩放窗口时禁止同步刷终端缓冲区",
        None,
        vec![],
        vec![active_peer.clone()],
        Trigger::ExplicitNorm,
    )
    .unwrap();
    assert!(
        matches!(disputed_norm, ProposeResult::Accepted { .. }),
        "contradicts must route even user-sourced norms to owner review"
    );

    // Approving the disputed proposal commits symmetric contradicts + related links.
    store.review(&pending_id, Verdict::Approve).unwrap();
    let peer_relations = store.relations(&active_peer, 10).unwrap();
    assert!(peer_relations.iter().any(|r| {
        r.id == pending_id && r.kind == "contradicts" && r.direction == "symmetric"
    }));
}

#[test]
fn read_with_backlinks_returns_both() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let a = store
        .write_for_test("u", None, Scope::Shared, "fact A 内容", vec![], None)
        .unwrap();
    // 直接 write_for_test_full 一条 related 指向 A
    let _b = store
        .write_for_test_full(
            "u",
            None,
            Scope::Shared,
            "fact B 反链 A",
            vec![],
            None,
            Kind::Gotcha,
            None,
            vec![],
            vec![], // links 字段空
        )
        .unwrap();
    // 手动 approve 一条带 related 的(走 propose+review)
    let r = store
        .propose(
            "u2",
            None,
            Scope::Shared,
            "C 引用 A",
            vec![],
            None,
            None,
            None,
            false,
            None,
            None,
        )
        .unwrap();
    let c = match r {
        ProposeResult::Accepted { id } => id,
        _ => panic!(),
    };
    store
        .review(
            &c,
            Verdict::EditThenApprove {
                body: None,
                tags: None,
                scope: None,
                confidence: None,
                related: Some(vec![a.clone()]),
                contradicts: None,
                title: None,
            },
        )
        .unwrap();

    let r = store.read_with_backlinks(&a).unwrap();
    assert_eq!(r.fact.meta.id, a);
    assert!(r.backlinks.iter().any(|b| b.id == c && b.kind == "related"));
    assert!(r
        .relations
        .iter()
        .any(|relation| relation.id == c && relation.direction == "symmetric"));
}

#[test]
fn approved_fact_relations_can_be_updated_and_removed() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let a = store
        .write_for_test("u", None, Scope::Shared, "editable anchor", vec![], None)
        .unwrap();
    let b = store
        .write_for_test("u", None, Scope::Shared, "editable peer", vec![], None)
        .unwrap();

    store
        .update_relations(&a, vec![b.clone(), b.clone(), a.clone()], vec![])
        .unwrap();
    assert_eq!(store.read(&a).unwrap().meta.related, vec![b.clone()]);
    assert!(store
        .relations(&b, 10)
        .unwrap()
        .iter()
        .any(|relation| relation.id == a && relation.direction == "symmetric"));

    store.update_relations(&a, vec![], vec![]).unwrap();
    assert!(store.relations(&b, 10).unwrap().is_empty());
}

#[test]
fn legacy_links_field_migrates_to_related_on_reconcile() {
    // 直接在 vault 里手写一份带 `links: [01ABC]` 的老 fact,reconcile 后应迁到 related
    let tmp = TempDir::new().unwrap();
    // 先 open 让目录建起来 + 索引初始化(无 fact)
    {
        let _ = MemoryStore::open(tmp.path()).unwrap();
    }
    // 写一个老格式 fact + 一个被引用 fact(避免 reconcile 把它当孤儿删)
    let target_id = "01TARGET00000000000000000";
    let with_links_id = "01OLD00000000000000000000";
    let target_md = format!(
        "---\nid: {}\nauthor: u\nscope: shared\ncreated: 2026-05-01T00:00:00Z\nconfidence: 0.8\ntags: []\ndeprecated: false\n---\nbeing pointed at\n",
        target_id
    );
    let with_links_md = format!(
        "---\nid: {}\nauthor: u\nscope: shared\ncreated: 2026-05-01T00:00:00Z\nconfidence: 0.8\ntags: []\ndeprecated: false\nlinks:\n  - {}\n---\nold fact pointing\n",
        with_links_id, target_id
    );
    std::fs::write(
        tmp.path()
            .join("vault")
            .join("facts")
            .join(format!("{}.md", target_id)),
        target_md,
    )
    .unwrap();
    std::fs::write(
        tmp.path()
            .join("vault")
            .join("facts")
            .join(format!("{}.md", with_links_id)),
        with_links_md,
    )
    .unwrap();

    // 重新 open → 触发 reconcile
    let store = MemoryStore::open(tmp.path()).unwrap();

    // 重新读 fact:related 应包含 target,links 应已清空
    let f = store.read(with_links_id).unwrap();
    assert_eq!(f.meta.related, vec![target_id.to_string()]);
    assert!(
        f.meta.links.is_empty(),
        "legacy links should be cleared after migration"
    );

    // 反链:target 应被 with_links 引用(kind=related)
    let bls = store.backlinks(target_id).unwrap();
    assert!(
        bls.iter()
            .any(|b| b.id == with_links_id && b.kind == "related"),
        "expected related backlink after migration, got {:?}",
        bls
    );
}

#[test]
fn obsidian_refresh_uses_existing_note_names_and_preserves_markdown() {
    let root = tempfile::tempdir().unwrap();
    let store = MemoryStore::open(root.path()).unwrap();
    let dir = facts_dir(root.path());
    let source = dir.join("source.md");
    let target = dir.join("renamed target.md");
    let original = "---\nid: source\nauthor: user\nscope: shared\ncreated: 2026-01-01T00:00:00Z\nconfidence: 1.0\nrelated: [target]\n---\nOriginal text";
    std::fs::write(&source, original).unwrap();
    std::fs::write(
        &target,
        original
            .replace("id: source", "id: target")
            .replace("related: [target]\n", ""),
    )
    .unwrap();

    assert_eq!(store.refresh_obsidian_links().unwrap(), 1);
    let rendered = std::fs::read_to_string(&source).unwrap();
    assert!(rendered.contains("[[renamed target]]"));
    assert_eq!(
        Fact::from_markdown(&rendered).unwrap().body,
        "Original text"
    );
    assert_eq!(store.refresh_obsidian_links().unwrap(), 0);
    std::fs::rename(target, dir.join("other.md")).unwrap();
    assert_eq!(store.refresh_obsidian_links().unwrap(), 1);
    assert!(std::fs::read_to_string(&source)
        .unwrap()
        .contains("[[other]]"));
    std::fs::write(dir.join("other.md"), "# Unrelated note").unwrap();
    assert_eq!(store.refresh_obsidian_links().unwrap(), 1);
    assert_eq!(std::fs::read_to_string(&source).unwrap(), original);
}

#[test]
fn reconcile_idempotent_links_table() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let a = store
        .write_for_test(
            "u",
            None,
            Scope::Shared,
            "fact A 锚点不同内容",
            vec![],
            None,
        )
        .unwrap();
    let _b = {
        let r = store
            .propose(
                "u",
                None,
                Scope::Shared,
                "fact B 引用 A 的内容是另外一回事",
                vec![],
                None,
                None,
                None,
                false,
                None,
                None,
            )
            .unwrap();
        let id = match r {
            ProposeResult::Accepted { id } => id,
            _ => panic!(),
        };
        store
            .review(
                &id,
                Verdict::EditThenApprove {
                    body: None,
                    tags: None,
                    scope: None,
                    confidence: None,
                    related: Some(vec![a.clone()]),
                    contradicts: None,
                    title: None,
                },
            )
            .unwrap();
        id
    };

    // 第一次反链
    let before = store.backlinks(&a).unwrap();
    // 跑两次 reconcile
    store.reconcile().unwrap();
    let after1 = store.backlinks(&a).unwrap();
    store.reconcile().unwrap();
    let after2 = store.backlinks(&a).unwrap();
    assert_eq!(before.len(), after1.len());
    assert_eq!(after1.len(), after2.len());
    assert!(after2.iter().any(|x| x.kind == "related"));
}

#[test]
fn glob_path_match_boosts_score() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    // 同样的 body / confidence / 时间,只 applies_to 不同
    let _matched = store
        .write_for_test_full(
            "u",
            None,
            Scope::Shared,
            "deadlock 在 PtyHost 路径上",
            vec![],
            Some(0.8),
            Kind::Gotcha,
            None,
            vec!["src/pty/**".into()],
            vec![],
        )
        .unwrap();
    let _other = store
        .write_for_test_full(
            "u",
            None,
            Scope::Shared,
            "deadlock 通用条目无路径限制",
            vec![],
            Some(0.8),
            Kind::Gotcha,
            None,
            vec![],
            vec![],
        )
        .unwrap();

    // 不传 current_path:两条分数差异主要由 BM25 决定,排序难预测 — 跳过断言
    // 传 current_path 命中 src/pty/x.rs:matched 应排第一
    let with_path = store
        .search_with_opts(&SearchOpts {
            query: "deadlock",
            top_k: 5,
            current_path: Some("src/pty/host.rs"),
            ..Default::default()
        })
        .unwrap();
    assert!(with_path.len() >= 2);
    // matched 必须比 other 排前(matched 的 path bonus = 1.0,other = 0.0)
    let matched_pos = with_path.iter().position(|h| h.id == _matched).unwrap();
    let other_pos = with_path.iter().position(|h| h.id == _other).unwrap();
    assert!(
        matched_pos < other_pos,
        "path-matched fact should rank higher"
    );
}

#[test]
fn bump_recall_increments_and_reranks() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let a = store
        .write_for_test(
            "u",
            None,
            Scope::Shared,
            "deadlock 通用 A",
            vec![],
            Some(0.8),
        )
        .unwrap();
    let b = store
        .write_for_test(
            "u",
            None,
            Scope::Shared,
            "deadlock 通用 B",
            vec![],
            Some(0.8),
        )
        .unwrap();
    // 没点击的话两条 confidence/recency 一样,只看 BM25
    // 给 b 点 5 次,b 应排在前
    for _ in 0..5 {
        store.bump_recall(&b, Some("deadlock")).unwrap();
    }
    let hits = store.search("deadlock", None, 10, false).unwrap();
    let ap = hits.iter().position(|h| h.id == a).unwrap();
    let bp = hits.iter().position(|h| h.id == b).unwrap();
    assert!(
        bp < ap,
        "b should rank higher after recall_clicked: a={}, b={}",
        ap,
        bp
    );
}

#[test]
fn aggregate_recall_30d_reads_jsonl_into_columns() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let a = store
        .write_for_test(
            "u",
            None,
            Scope::Shared,
            "test fact for aggregate",
            vec![],
            None,
        )
        .unwrap();
    // 模拟 GUI 跨进程写 metrics,然后启动时聚合
    // 直接 bump_recall 多次,然后清空列再 aggregate
    for _ in 0..3 {
        store.bump_recall(&a, None).unwrap();
    }
    // 手动把列清 0(模拟启动时 fresh DB,只有 metrics.jsonl 里有点击记录)
    store
        .conn
        .execute(
            "UPDATE facts SET recall_clicked_count_30d = 0 WHERE id = ?1",
            params![a],
        )
        .unwrap();
    let updated = store.aggregate_recall_30d().unwrap();
    assert!(updated >= 1);
    let count: i64 = store
        .conn
        .query_row(
            "SELECT recall_clicked_count_30d FROM facts WHERE id = ?1",
            params![a],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(count, 3);
}

#[test]
fn record_recall_dedupes_per_session_and_survives_reindex_and_aggregate() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let a = store
        .write_for_test(
            "u",
            None,
            Scope::Shared,
            "deadlock 通用 A",
            vec![],
            Some(0.8),
        )
        .unwrap();
    let b = store
        .write_for_test(
            "u",
            None,
            Scope::Shared,
            "deadlock 通用 B",
            vec![],
            Some(0.8),
        )
        .unwrap();
    // 一次调用里重复 id 只算一次
    assert_eq!(
        store
            .record_recall(
                "session-1",
                &[a.clone(), b.clone(), a.clone()],
                Some("deadlock"),
                Some("shared")
            )
            .unwrap(),
        2
    );
    // 同一 session × 同一 fact 再命中不计
    assert_eq!(
        store
            .record_recall("session-1", &[a.clone()], None, None)
            .unwrap(),
        0
    );
    // 另一个 session 是新的去重维度
    assert_eq!(
        store
            .record_recall("session-2", &[a.clone()], None, None)
            .unwrap(),
        1
    );
    let hits = store.search("deadlock", None, 10, false).unwrap();
    assert_eq!(hits.iter().find(|h| h.id == a).unwrap().recall_count, 2);
    assert_eq!(hits.iter().find(|h| h.id == b).unwrap().recall_count, 1);
    assert_eq!(
        store
            .list_recent(None, 24)
            .unwrap()
            .iter()
            .find(|h| h.id == a)
            .unwrap()
            .recall_count,
        2
    );
    let last: Option<i64> = store
        .conn
        .query_row(
            "SELECT last_recalled_at FROM facts WHERE id = ?1",
            params![a],
            |r| r.get(0),
        )
        .unwrap();
    assert!(last.unwrap_or(0) > 0, "last_recalled_at must be updated");

    // 同 id 重写(commit_to_facts)不能把召回列清零
    let mut fact = store.read(&a).unwrap();
    fact.body = "deadlock 通用 A (edited body)".into();
    store.commit_to_facts(&fact).unwrap();
    let hits = store.search("deadlock", None, 10, false).unwrap();
    assert_eq!(hits.iter().find(|h| h.id == a).unwrap().recall_count, 2);
    assert_eq!(hits.iter().find(|h| h.id == b).unwrap().recall_count, 1);

    // 30 天聚合从 metrics 的 hit_ids 重算,窗口外的事件不计
    let mut stale = MetricsEvent::new(EventKind::Recall)
        .session_id("old-session")
        .hit_ids(vec![a.clone(), b.clone()]);
    stale.ts = (now_secs() - 31 * 86400) as i64;
    store.metrics().append(&stale);
    store
        .conn
        .execute("UPDATE facts SET recall_count_30d = 0", [])
        .unwrap();
    assert!(store.aggregate_recall_30d().unwrap() >= 2);
    let hits = store.search("deadlock", None, 10, false).unwrap();
    assert_eq!(hits.iter().find(|h| h.id == a).unwrap().recall_count, 2);
    assert_eq!(hits.iter().find(|h| h.id == b).unwrap().recall_count, 1);
    assert_eq!(
        store
            .list_recent(None, 24)
            .unwrap()
            .iter()
            .find(|h| h.id == a)
            .unwrap()
            .recall_count,
        2
    );
}

#[test]
fn search_hit_without_recall_count_deserializes_to_zero() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    store
        .write_for_test(
            "u",
            None,
            Scope::Shared,
            "deadlock 通用 A",
            vec![],
            Some(0.8),
        )
        .unwrap();
    let hit = store.search("deadlock", None, 1, false).unwrap().remove(0);
    let value = serde_json::to_value(&hit).unwrap();
    let mut legacy = value.as_object().unwrap().clone();
    legacy.remove("recall_count");
    let legacy: SearchHit = serde_json::from_value(serde_json::Value::Object(legacy)).unwrap();
    assert_eq!(legacy.recall_count, 0);
}

#[test]
fn short_query_fallback_exposes_recall_count() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let a = store
        .write_for_test(
            "u",
            None,
            Scope::Shared,
            "GUI 走 Channel",
            vec![],
            Some(0.8),
        )
        .unwrap();
    store
        .record_recall("session-1", &[a.clone()], Some("ui"), None)
        .unwrap();
    let hits = store.search("ui", None, 10, false).unwrap();
    assert_eq!(hits.iter().find(|h| h.id == a).unwrap().recall_count, 1);
}

#[test]
fn short_query_under_3_chars_falls_back_to_like() {
    // 关键回归:trigram tokenizer 不能命中 < 3 字符 query。
    // 用户搜 "ui" 能找到 body 含 "GUI" 或 "ui" 的条目。
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let id_gui = store
        .write_for_test(
            "u",
            None,
            Scope::Shared,
            "GUI 用 tauri::ipc::Channel 传字节,不要走 emit",
            vec![],
            None,
        )
        .unwrap();
    let _id_unrelated = store
        .write_for_test(
            "u",
            None,
            Scope::Shared,
            "完全无关的另一条记录",
            vec![],
            None,
        )
        .unwrap();

    // FTS 直接搜 "ui" 会 0 命中 — 我们的 search 会自动走 LIKE fallback
    let hits = store.search("ui", None, 10, false).unwrap();
    assert!(
        hits.iter().any(|h| h.id == id_gui),
        "short query 'ui' should match 'GUI' substring via LIKE fallback, got {:?}",
        hits.iter().map(|h| h.id.clone()).collect::<Vec<_>>()
    );
}

#[test]
fn short_query_respects_filters() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    // 两条都有 "ui" 子串,只有一条是 dead_end
    let _gotcha = store
        .write_for_test_full(
            "u",
            None,
            Scope::Shared,
            "GUI gotcha 路径",
            vec![],
            None,
            Kind::Gotcha,
            None,
            vec![],
            vec![],
        )
        .unwrap();
    let dead = store
        .write_for_test_full(
            "u",
            None,
            Scope::Shared,
            "GUI 用 prompt 弹框失败的方案",
            vec![],
            None,
            Kind::DeadEnd,
            None,
            vec![],
            vec![],
        )
        .unwrap();

    // 短 query "ui" + kind=dead_end → 仅一条
    let hits = store
        .search_with_opts(&SearchOpts {
            query: "ui",
            top_k: 10,
            kinds: vec![Kind::DeadEnd],
            ..Default::default()
        })
        .unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, dead);
}

#[test]
fn short_query_with_sql_wildcards_treated_as_literal() {
    // 用户搜 "%" 不应匹配所有 — 我们 LIKE ESCAPE 把它当字面量
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let plain = store
        .write_for_test("u", None, Scope::Shared, "无百分号的内容 abc", vec![], None)
        .unwrap();
    let with_pct = store
        .write_for_test(
            "u",
            None,
            Scope::Shared,
            "含百分号 50% off 的内容",
            vec![],
            None,
        )
        .unwrap();
    let hits = store.search("%", None, 10, false).unwrap();
    // 含 "%" 的必须命中
    assert!(
        hits.iter().any(|h| h.id == with_pct),
        "literal % should match fact containing the % character"
    );
    // 不含的不应被命中(若 ESCAPE 失效,LIKE '%%%' 会匹配所有 → plain 也会出现)
    assert!(
        !hits.iter().any(|h| h.id == plain),
        "% should be a literal, not a wildcard — plain fact should NOT match"
    );
}

// ─── 2026-06 重复检测改造回归 ──────────────────────────────────────────

/// 阈值锁定:DUP_THRESHOLD 抬到 0.75。
/// 锁住常量,防止后续被无意改回低值。
#[test]
fn dup_threshold_is_at_least_zero_seven_five() {
    // 直接断言常量,改它必须改这里 — 强制讨论
    assert!(
        DUP_THRESHOLD >= 0.75 - 1e-6,
        "DUP_THRESHOLD lowered below 0.75; previous value 0.5 caused false-positive dup rejections \
         on short rule-like text. Re-justify in PR before lowering."
    );
}

/// 真实场景回归:两条「项目规范类」短文本,语义完全不同,只共享高频结构性词
/// (i18n 双语同步 / clang 配置同步)。0.5 阈值时被误判为 duplicate(用户实测 0.52),
/// 0.75 阈值后两条都应被接受。
#[test]
fn rule_like_short_facts_no_longer_misflagged_as_duplicate() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    // 已有的 i18n 规则
    store
        .write_for_test(
            "user",
            None,
            Scope::Shared,
            "apps/mobile (Flutter) 任何新增/修改的 UI 文案都必须走 AppLocalizations + intl_zh.arb / intl_en.arb 双语同步,禁止硬编码中文或英文。",
            vec!["i18n".into(), "flutter".into()],
            None,
        )
        .unwrap();

    // 新提:完全不同语义,但都含「禁止 / 必须 / 同步」类结构词
    let r = store
        .propose(
            "codebuddy",
            None,
            Scope::Shared,
            "客户端 C++ 项目必须通过 palm-device-sync-rules 同步 .clang-format / .clang-tidy,禁止本地手改。",
            vec!["clang".into(), "cxx".into()],
            None,
            None,
            None,
            false,
            None,
            None,            )
        .unwrap();

    match r {
        ProposeResult::Accepted { .. } => {}
        ProposeResult::Duplicate(info) => panic!(
            "expected acceptance — short rule-like facts of different topics should not collide. \
             similarity={} top_id={} candidates={}",
            info.similarity,
            info.existing_id,
            info.candidates.len()
        ),
        other => panic!("unexpected: {:?}", other),
    }
}

/// `force=true` 跳过近似查重,但**不**跳过完全相同(A 路径)。
#[test]
fn force_skips_fts_dup_but_not_exact_dup() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    // 种子一条
    store
        .write_for_test(
            "user",
            None,
            Scope::Shared,
            "PtyHost::kill 必须用 clone_killer 拿独立 kill 句柄",
            vec![],
            None,
        )
        .unwrap();

    // 完全相同 + force=true → 仍被拦(A 路径)
    let r = store
        .propose(
            "codebuddy",
            None,
            Scope::Shared,
            "PtyHost::kill 必须用 clone_killer 拿独立 kill 句柄",
            vec![],
            None,
            None,
            None,
            true, // force,
            None,
            None,
        )
        .unwrap();
    assert!(
        matches!(r, ProposeResult::Duplicate(info) if (info.similarity - 1.0).abs() < 1e-3),
        "force MUST NOT bypass exact-duplicate detection"
    );
}

/// FTS 近似查重(B 路径):不带 force → Duplicate;force=true → Accepted。
/// body 不完全相同(规避 A 路径),但共享足够词汇命中 DUP_THRESHOLD。
#[test]
fn force_true_skips_fts_near_dup_and_accepts() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    // 先塞一批不相关 decoy,让 facts_fts 里文档数 > 1 ——
    // bm25 的 IDF 项才有意义:目标 token 越稀有,命中时 bm25 越负 → bm25_norm→1。
    for i in 0..20 {
        store
            .write_for_test(
                "user",
                None,
                Scope::Shared,
                &format!("无关噪声文档 alpha{i} beta{i} 随便写点别的内容填充语料库"),
                vec![],
                Some(0.5),
            )
            .unwrap();
    }

    // 种子一条:含一个在语料里独一无二的稀有 token,confidence 拉满抬高总分。
    let seed_body = "zqxwvk clonekiller 这条规则讲 PtyHost kill 必须用独立句柄 zqxwvk";
    store
        .write_for_test("user", None, Scope::Shared, seed_body, vec![], Some(1.0))
        .unwrap();

    // 近似(非完全相同):共享稀有 token → 规避 A 路径(规范化 body 不等),
    // 但稀有 token 的 trigram 命中 → bm25 强负 → FTS 分数稳过 DUP_THRESHOLD。
    let near = "zqxwvk clonekiller 这条规则讲 PtyHost kill 必须用独立句柄 zqxwvk 见模块文档";

    // 不带 force → 判 Duplicate(B 路径)
    let r = store
        .propose(
            "codebuddy",
            None,
            Scope::Shared,
            near,
            vec![],
            None,
            None,
            None,
            false,
            None,
            None,
        )
        .unwrap();
    assert!(
        matches!(r, ProposeResult::Duplicate(_)),
        "FTS near-duplicate should be flagged without force, got {:?}",
        r
    );

    // 带 force=true → 跳过 B,Accepted
    let r = store
        .propose(
            "codebuddy",
            None,
            Scope::Shared,
            near,
            vec![],
            None,
            None,
            None,
            true, // force,
            None,
            None,
        )
        .unwrap();
    assert!(
        matches!(r, ProposeResult::Accepted { .. }),
        "force=true must skip FTS near-dup and accept, got {:?}",
        r
    );
}

/// duplicate 返回 `candidates` 数组(top-K),让 agent 自己挑:
/// supersedes / force / 放弃。
/// 这里制造一条注定能命中 FTS 阈值的近似 fact(完全一致 body)→ candidates 至少 1 条
#[test]
fn duplicate_info_returns_candidates_array() {
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let _existing = store
        .write_for_test(
            "user",
            None,
            Scope::Shared,
            "foo bar 必须用 X",
            vec![],
            None,
        )
        .unwrap();

    let r = store
        .propose(
            "codebuddy",
            None,
            Scope::Shared,
            "foo bar 必须用 X", // 完全相同 → A 路径
            vec![],
            None,
            None,
            None,
            false,
            None,
            None,
        )
        .unwrap();

    match r {
        ProposeResult::Duplicate(info) => {
            assert!(
                !info.candidates.is_empty(),
                "candidates must contain at least the existing top match"
            );
            assert_eq!(info.candidates[0].id, info.existing_id);
        }
        other => panic!("expected Duplicate, got {:?}", other),
    }
}

#[test]
fn index_only_never_initializes_or_locks_the_vault() {
    let tmp = TempDir::new().unwrap();
    assert!(MemoryStore::open_index_only(tmp.path()).is_err());
    assert!(!private_dir(tmp.path()).exists());
    drop(MemoryStore::open(tmp.path()).unwrap());
    let _lock = exclusive_lock(&private_dir(tmp.path()).join("vault.lock")).unwrap();
    let reader = MemoryStore::open_index_only(tmp.path()).unwrap();
    assert!(reader.conn.is_readonly(rusqlite::DatabaseName::Main).unwrap());
    assert_eq!(reader.conn.query_row("PRAGMA busy_timeout", [], |r| r.get::<_, i32>(0)).unwrap(), 5000);
}

#[test]
fn hourly_recall_rollup_truncates_wal() {
    let dir = TempDir::new().unwrap();
    let mut store = MemoryStore::open(dir.path()).unwrap();
    store.conn.execute_batch("CREATE TABLE checkpoint_probe (id INTEGER)").unwrap();
    let wal = sqlite_path(dir.path()).with_extension("sqlite-wal");
    assert!(wal.metadata().unwrap().len() > 0);
    store.aggregate_recall_30d().unwrap();
    assert_eq!(wal.metadata().unwrap().len(), 0);
}

#[test]
fn review_reminder_is_not_an_automatic_recall_veto() {
    let dir = TempDir::new().unwrap();
    let mut store = MemoryStore::open(dir.path()).unwrap();
    let id = store
        .write_for_test(
            "tester",
            None,
            Scope::Shared,
            "Semaphore caution",
            vec![],
            Some(0.9),
        )
        .unwrap();
    store
        .conn
        .execute(
            "UPDATE facts SET created_ts=unixepoch()-181*86400 WHERE id=?1",
            [&id],
        )
        .unwrap();
    assert!(store.fact_health(&id).unwrap().needs_review);
    assert!(store.auto_applicable(&id, None).unwrap());
    store
        .record_feedback(&["shared".into()], &id, "reviewer", false)
        .unwrap();
    assert!(!store.auto_applicable(&id, None).unwrap());
}

#[test]
fn preload_fills_after_ineligible_rows_before_truncating() {
    let dir = TempDir::new().unwrap();
    let mut store = MemoryStore::open(dir.path()).unwrap();
    let id = store.write_for_test(
        "tester", None, Scope::Shared, "Semaphore caution", vec![], Some(0.8),
    ).unwrap();
    for i in 0..16 {
        store.write_for_test_full(
            "tester", None, Scope::Shared, &format!("Semaphore {i}"), vec![],
            Some(1.0), Kind::Invariant, None, vec!["other/**".into()], vec![],
        ).unwrap();
    }
    let hits = store.preload_hits(&["shared".into()], "Semaphore", None, 1).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, id);
}

#[test]
fn glob_validation_and_cached_matching_share_the_same_policy() {
    assert!(retrieval::checked_glob("src/{lib,{core,ui}}.rs").is_err());
    assert!(!retrieval::path_matches("src/{lib,{core,ui}}.rs", "src/ui.rs"));
    for _ in 0..2 {
        assert!(retrieval::path_matches("src/{lib,ui}.rs", "src/ui.rs"));
        assert!(!retrieval::path_matches("src/{lib,ui}.rs", "src/other.rs"));
    }
}

#[test]
fn current_project_survives_a_full_shared_candidate_window() {
    let dir = TempDir::new().unwrap();
    let mut store = MemoryStore::open(dir.path()).unwrap();
    for i in 0..55 {
        store.write_for_test("tester", None, Scope::Shared,
            &format!("Semaphore rule {i}"), vec![], Some(0.99)).unwrap();
    }
    let id = store.write_for_test("tester", None, Scope::Project("local".into()),
        "Semaphore rule 99", vec![], Some(0.9)).unwrap();
    let scopes = ["project:local".into(), "shared".into()];
    assert_eq!(store.preload_hits(&scopes, "Semaphore", None, 1).unwrap()[0].id, id);
}
