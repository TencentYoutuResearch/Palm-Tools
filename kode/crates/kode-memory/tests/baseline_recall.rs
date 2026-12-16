//! Offline retrieval benchmark on hand-written Kode questions. Queries are
//! scoped exactly as an agent would be, with unrelated projects in the vault.
//! The latency report measures warm local calls, excluding corpus construction.
//! Run with cargo test -p kode-memory --test baseline_recall -- --nocapture

use kode_memory::{MemoryStore, Scope};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::time::Instant;
use tempfile::TempDir;

#[derive(Debug, Deserialize)]
struct Seed {
    id: String,
    scope: String,
    body: String,
    tags: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct Query {
    query: String,
    expected_id: Option<String>,
}

fn load_jsonl<T: for<'de> Deserialize<'de>>(text: &str) -> Vec<T> {
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with("//"))
        .map(|l| serde_json::from_str(l).expect("parse jsonl line"))
        .collect()
}

fn measure(extra_facts: usize) {
    let seeds: Vec<Seed> = load_jsonl(include_str!("baseline/seeds.jsonl"));
    let mut queries: Vec<Query> = load_jsonl(include_str!("baseline/queries.jsonl"));
    let negatives: Vec<Query> = load_jsonl(include_str!("baseline/no_answer.jsonl"));
    assert!(seeds.len() >= 50);
    let total = queries.len();
    let unanswered = negatives.len();
    assert!(total >= 100 && queries.iter().all(|q| q.expected_id.is_some()));
    assert!(unanswered >= 20 && negatives.iter().all(|q| q.expected_id.is_none()));
    queries.extend(negatives);

    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let mut ids = HashMap::new();
    let mut unique = HashSet::new();
    for seed in &seeds {
        let id = store
            .write_for_test(
                "baseline-seed",
                None,
                Scope::parse(&seed.scope).unwrap(),
                &seed.body,
                seed.tags.clone(),
                None,
            )
            .unwrap();
        assert!(ids.insert(&seed.id, id).is_none());
    }
    // Insert exact matches in another project to catch accidental global search.
    for q in &queries {
        assert!(unique.insert(q.query.trim().to_lowercase()));
        store
            .write_for_test(
                "other",
                None,
                Scope::Project("unrelated".into()),
                &q.query,
                vec![],
                Some(1.0),
            )
            .unwrap();
    }
    for i in 0..extra_facts {
        let scope = if i % 2 == 0 {
            Scope::Project("kode".into())
        } else {
            Scope::Shared
        };
        store
            .write_for_test(
                "fixture",
                None,
                scope,
                &format!("构建样本 {i}: runner-{i} 启动 Svelte 界面前需要先检查依赖，GUI 资源构建顺序可在日志查看。"),
                vec!["build".into()],
                Some(0.6),
            )
            .unwrap();
    }
    let scopes = ["project:kode".to_string(), "shared".to_string()];
    let mut top1 = 0;
    let mut top5 = 0;
    let mut empty_positive = 0;
    let mut correct_empty = 0;
    let mut prefixed_top5 = 0;
    let preamble = "今天我们在排查线上用户有时出现的一些偶现问题，经过很多次重复尝试之后，发现只有使用四个或更多连续页面时，才能够观察到这种情况，能帮忙定位下 ";
    let mut timings = Vec::new();
    for q in &queries {
        let start = Instant::now();
        let hits = store.agent_search(&scopes, &q.query, None, 5).unwrap();
        timings.push(start.elapsed());
        assert!(hits.len() <= 5 && hits.iter().all(|h| scopes.contains(&h.scope)));
        let Some(expected) = &q.expected_id else {
            if hits.is_empty() {
                correct_empty += 1;
            } else {
                println!("  false positive: {:?} → {}", q.query, hits[0].snippet);
            }
            continue;
        };
        let id = ids.get(expected).expect("query references an unknown seed");
        if extra_facts == 0 {
            let query = format!("{preamble}{}", q.query);
            let prefixed = store.agent_search(&scopes, &query, None, 5).unwrap();
            prefixed_top5 += usize::from(prefixed.iter().any(|h| &h.id == id));
        }
        let position = hits.iter().position(|h| &h.id == id);
        top1 += usize::from(position == Some(0));
        top5 += usize::from(position.is_some());
        empty_positive += usize::from(hits.is_empty());
        if position.is_none() {
            println!("  missed: {:?} → {expected}", q.query);
        }
    }
    timings.sort_unstable();
    println!(
        "{} facts, {total} queries + {unanswered} absent | Top-1 {top1}/{total} ({:.1}%), Top-5 {top5}/{total} ({:.1}%), zero hits {empty_positive}, correct empty {correct_empty}/{unanswered}, p50 {:?}, p95 {:?}",
        store.count().unwrap(), 100. * top1 as f64 / total as f64, 100. * top5 as f64 / total as f64,
        timings[timings.len()/2], timings[timings.len()*95/100],
    );
    // Allow small tie-breaking variations, but catch the observed 104/119
    // Top-1, 117/119 Top-5 and 19/20 correct-empty regression.
    assert!(top1 * 100 >= total * 92);
    assert!(top5 * 100 >= total * 99);
    assert_eq!(correct_empty, unanswered);
    if extra_facts == 0 {
        println!("long Chinese preamble: Top-5 {prefixed_top5}/{total}");
        assert!(prefixed_top5 * 100 >= total * 98);
    }
}

#[test]
fn baseline_recall_meets_threshold() {
    measure(0);
}

#[test]
#[ignore = "extra 1000 filesystem writes; run explicitly to compare latency at scale"]
fn recall_with_background_facts() {
    measure(1000);
}

/// Real-world long / mixed-language questions replayed against the same
/// baseline corpus. Guards the keyword extraction, synonym expansion and
/// coverage bounding added for the 30-day zero-hit regression.
#[test]
fn real_world_long_and_mixed_language_queries_keep_top5_recall() {
    let seeds: Vec<Seed> = load_jsonl(include_str!("baseline/seeds.jsonl"));
    let questions: Vec<Query> = load_jsonl(include_str!("baseline/real_world_queries.jsonl"));
    assert!(questions.len() >= 20);
    let tmp = TempDir::new().unwrap();
    let mut store = MemoryStore::open(tmp.path()).unwrap();
    let mut ids = HashMap::new();
    for seed in &seeds {
        let id = store
            .write_for_test(
                "baseline-seed", None,
                Scope::parse(&seed.scope).unwrap(), &seed.body, seed.tags.clone(), None,
            )
            .unwrap();
        ids.insert(seed.id.as_str(), id);
    }
    let scopes = ["project:kode".to_string(), "shared".to_string()];
    let mut top1 = 0;
    let mut top5 = 0;
    let mut zero = 0;
    for q in &questions {
        let hits = store.agent_search(&scopes, &q.query, None, 5).unwrap();
        let expected = ids.get(q.expected_id.as_deref().unwrap()).expect("unknown seed");
        let position = hits.iter().position(|hit| &hit.id == expected);
        top1 += usize::from(position == Some(0));
        top5 += usize::from(position.is_some());
        zero += usize::from(hits.is_empty());
        if position.is_none() {
            println!("  real-world miss: {:?} → {}", q.query, q.expected_id.as_deref().unwrap());
        }
    }
    let total = questions.len();
    println!("real-world replay: {total} questions | Top-1 {top1}, Top-5 {top5}, zero-hit {zero}");
    assert!(zero * 100 <= total * 10, "zero-hit rate too high");
    assert!(top5 * 100 >= total * 80, "Top-5 recall regressed");
}
