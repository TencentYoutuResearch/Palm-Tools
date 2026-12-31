use super::*;
const DAY: u64 = 86_400_000;
fn reason(s: &str) -> String {
    let s = s.trim().to_lowercase();
    for (kind, keys) in [
        ("test_evidence", &["测试", "test", "pytest"][..]),
        ("revision", &["commit", "版本", "sha"][..]),
        ("evidence", &["证据", "evidence"][..]),
    ] {
        if keys.iter().any(|k| s.contains(k)) {
            return kind.into();
        }
    }
    crate::messaging::pa_home::hash(&s)
}
pub(super) fn record(
    hub: &Hub,
    bot: &Value,
    verdict: &str,
    evidence: &str,
    report: &Value,
) -> Result<()> {
    let Some(bot) = bot.as_str() else {
        return Ok(());
    };
    let key = format!("pa-dod-streak:{bot}");
    let old = hub.ext.store.state(&key)?.unwrap_or_default();
    let now = crate::now_ms();
    let category = reason(evidence);
    if verdict == "return"
        && old["category"] == category
        && now.saturating_sub(old["at"].as_u64().unwrap_or_default()) < DAY
        && old["report"] != *report
    {
        let cooldown = format!(
            "pa-dod-hint:{}",
            crate::messaging::pa_home::hash(&format!("{bot}:{category}"))
        );
        if hub
            .ext
            .store
            .state(&cooldown)?
            .is_none_or(|v| now.saturating_sub(v["at"].as_u64().unwrap_or_default()) >= DAY)
        {
            hub.ext.store.set_state(&cooldown,&json!({"at":now,"partner_id":bot,"reason":category,"evidence":[old["report"],report],"evolution_action":"evolve_pa_dod"}))?;
        }
    }
    hub.ext.store.set_state(
        &key,
        &if verdict == "return" {
            json!({"category":category,"at":now,"report":report})
        } else {
            Value::Null
        },
    )?;
    Ok(())
}
pub(in crate::messaging) fn recent(hub: &Hub) -> Result<Vec<Value>> {
    Ok(hub
        .ext
        .store
        .states_with_prefix("pa-dod-hint:")?
        .into_iter()
        .map(|(_, v)| v)
        .filter(|v| crate::now_ms().saturating_sub(v["at"].as_u64().unwrap_or_default()) < DAY)
        .take(10)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn dedup_return_streak() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::build_test_ctx(crate::Config::default(), "hint".into());
        let h = Hub::open(
            crate::messaging::Config {
                node_id: "hint".into(),
                database: dir.path().join("test.sqlite"),
                peers: vec![],
            },
            &ctx,
        )
        .unwrap();
        for (i, v) in ["return", "pass", "return", "return", "return"]
            .iter()
            .enumerate()
        {
            record(&h, &json!("worker"), v, "missing tests", &json!(i)).unwrap();
            let hints = recent(&h).unwrap();
            if i < 3 {
                assert!(hints.is_empty())
            } else {
                assert_eq!(hints.len(), 1);
                assert_eq!(hints[0]["evidence"], json!([2, 3]));
            }
        }
    }
}
