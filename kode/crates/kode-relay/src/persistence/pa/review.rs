//! Transactional PA proposal decisions and configuration revisions.

use anyhow::Result;
use kode_relay_protocol::{PaConfigSyncPatch, PaGlobalProposal};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};

use super::super::StateDb;

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ReviewAction {
    ApproveOnce,
    DraftWorktree,
    #[serde(alias = "trust_kind")]
    TrustCategoryL3,
    IgnoreDemote,
    DiscussWithPa,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct ReviewRequest {
    pub action: ReviewAction,
    pub note: Option<String>,
    pub expected_version: Option<i64>,
}

pub(crate) enum ReviewResult {
    Missing,
    Conflict,
    Invalid(&'static str),
    Saved(PaGlobalProposal, Option<PaConfigSyncPatch>),
}

impl StateDb {
    pub(crate) fn pending_pa_configs(
        &self,
        user: &str,
        versions: &std::collections::BTreeMap<String, i64>,
    ) -> Result<Vec<PaConfigSyncPatch>> {
        let db = self.0.lock();
        let mut stmt = db.prepare(
            "SELECT kind, version, payload_json FROM pa_config_revisions WHERE user_id = ?1 ORDER BY kind",
        )?;
        let mut rows = stmt.query([user])?;
        let mut patches = Vec::new();
        while let Some(row) = rows.next()? {
            let kind: String = row.get(0)?;
            let version: i64 = row.get(1)?;
            if version > versions.get(&kind).copied().unwrap_or(0) {
                let payload: serde_json::Value = serde_json::from_str(&row.get::<_, String>(2)?)?;
                let (payload, replace) = config_payload(payload);
                patches.push(PaConfigSyncPatch {
                    replace,
                    kind,
                    version,
                    payload,
                });
            }
        }
        Ok(patches)
    }

    pub(crate) fn review_pa_proposal(
        &self,
        user: &str,
        id: &str,
        review: &ReviewRequest,
        now: i64,
    ) -> Result<ReviewResult> {
        use ReviewAction::*;
        let mut db = self.0.lock();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let stored = tx
            .query_row(
                "SELECT body_json FROM global_proposals WHERE user_id = ?1 AND id = ?2",
                (user, id),
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        let Some(stored) = stored else {
            return Ok(ReviewResult::Missing);
        };
        let mut proposal: PaGlobalProposal = serde_json::from_str(&stored)?;
        if review
            .expected_version
            .is_some_and(|expected| expected != proposal.version)
        {
            return Ok(ReviewResult::Conflict);
        }
        if review.action == DiscussWithPa {
            return Ok(ReviewResult::Saved(proposal, None));
        }
        if proposal.status != "pending" {
            return Ok(ReviewResult::Conflict);
        }
        if review.action == TrustCategoryL3 && proposal.payload["risk"] != "low" {
            return Ok(ReviewResult::Invalid("L3 requires a low-risk proposal"));
        }
        let kind = match proposal.category.as_str() {
            "delegation_route_revision" => Some("delegation-roles"),
            "verification_dod" => Some("pa-dod"),
            _ => None,
        };
        let config = if matches!(review.action, ApproveOnce | TrustCategoryL3) {
            if let Some(kind) = kind {
                let Some(payload) = proposal.payload.get("config").cloned() else {
                    return Ok(ReviewResult::Invalid(
                        "configuration proposal has no config",
                    ));
                };
                let replace = proposal.payload["config_mode"] == "replace";
                let Some(patch) = save_config(&tx, user, kind, payload, replace)? else {
                    return Ok(ReviewResult::Invalid("invalid PA configuration"));
                };
                Some(patch)
            } else {
                None
            }
        } else {
            None
        };
        let (action, status) = match review.action {
            IgnoreDemote => ("ignore_demote", "cancelled"),
            DraftWorktree => ("draft_worktree", "approved_queued"),
            ApproveOnce if config.is_some() => ("approve_once", "approved"),
            ApproveOnce => ("approve_once", "approved_queued"),
            TrustCategoryL3 if config.is_some() => ("trust_category_l3", "approved"),
            TrustCategoryL3 => ("trust_category_l3", "approved_queued"),
            DiscussWithPa => unreachable!("discussion returns without closing the proposal"),
        };
        let Some(payload) = proposal.payload.as_object_mut() else {
            return Ok(ReviewResult::Invalid("proposal payload must be an object"));
        };
        payload.insert("action_taken".into(), action.into());
        if let Some(note) = &review.note {
            payload.insert("review_note".into(), note.clone().into());
        }
        proposal.status = status.into();
        proposal.version += 1;
        tx.execute(
            "UPDATE global_proposals SET version = ?3, updated_at_ms = ?4, body_json = ?5
             WHERE user_id = ?1 AND id = ?2",
            params![
                user,
                id,
                proposal.version,
                now,
                serde_json::to_string(&proposal)?
            ],
        )?;
        tx.commit()?;
        Ok(ReviewResult::Saved(proposal, config))
    }
    pub(crate) fn sync_reviewed_pa_proposal(
        &self, user: &str, proposal: &PaGlobalProposal, now: i64,
    ) -> Result<Option<PaConfigSyncPatch>> {
        let kind = match proposal.category.as_str() {
            "verification_dod" => "pa-dod",
            "delegation_route_revision" => "delegation-roles",
            _ => anyhow::bail!("unsupported PA configuration category"),
        };
        anyhow::ensure!(proposal.status == "done" && proposal.payload["action_taken"] == "approve_once",
            "PA proposal is not approved");
        let mut db = self.0.lock();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "INSERT INTO global_proposals(user_id, id, updated_at_ms, version, body_json)
             VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(user_id, id) DO NOTHING",
            params![user, proposal.id, now, proposal.version, serde_json::to_string(proposal)?],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        let patch = save_config(&tx, user, kind, proposal.payload["applied_config"].clone(),
            proposal.payload["config_mode"] == "replace")?
            .ok_or_else(|| anyhow::anyhow!("invalid PA configuration"))?;
        tx.commit()?;
        Ok(Some(patch))
    }
}

fn config_payload(mut value: serde_json::Value) -> (serde_json::Value, bool) {
    if value["replace"] == true && value["rules"].is_array() {
        let replace = value["replace"].as_bool().unwrap_or(false);
        (value["rules"].take(), replace)
    } else {
        (value, false)
    }
}

fn save_config(
    tx: &rusqlite::Transaction<'_>, user: &str, kind: &str,
    mut payload: serde_json::Value, mut replace: bool,
) -> Result<Option<PaConfigSyncPatch>> {
    if kind == "pa-dod" {
        use kode_relay_protocol::PaDodRule;
        let Ok(rules) = serde_json::from_value::<Vec<PaDodRule>>(payload) else {
            return Ok(None);
        };
        let mut ids = std::collections::HashSet::new();
        if rules.iter().any(|rule| {
            rule.id.trim().is_empty() || rule.task_type.trim().is_empty()
                || rule.rule.trim().is_empty() || !ids.insert(&rule.id)
        }) {
            return Ok(None);
        }
        let mut merged = Vec::<PaDodRule>::new();
        if !replace {
            let previous = tx.query_row(
                "SELECT payload_json FROM pa_config_revisions WHERE user_id = ?1 AND kind = ?2",
                params![user, kind], |row| row.get::<_, String>(0),
            ).optional()?;
            if let Some(previous) = previous {
                let (previous, replaced) = config_payload(serde_json::from_str(&previous)?);
                replace = replaced;
                merged = serde_json::from_value(previous)?;
            }
        }
        for rule in rules {
            merged.retain(|previous| previous.id != rule.id);
            merged.push(rule);
        }
        payload = serde_json::to_value(merged)?;
    } else if !payload.is_array()
        && !(payload["version"] == 1 && payload["roles"].is_array())
    {
        return Ok(None);
    }
    let stored = if kind == "pa-dod" && replace {
        serde_json::json!({"rules": payload, "replace": true})
    } else {
        payload.clone()
    };
    let version = tx.query_row(
        "INSERT INTO pa_config_revisions (user_id, kind, version, payload_json)
         VALUES (?1, ?2, 1, ?3) ON CONFLICT(user_id, kind) DO UPDATE SET
          version = version + 1, payload_json = excluded.payload_json RETURNING version",
        params![user, kind, serde_json::to_string(&stored)?], |row| row.get(0),
    )?;
    Ok(Some(PaConfigSyncPatch { kind: kind.into(), version, payload, replace }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn approved_desktop_patches_sync_once_and_stay_account_scoped() {
        let (db, _) = StateDb::open(std::path::Path::new(":memory:")).unwrap();
        let proposal = PaGlobalProposal {
            id: "task-config".into(),
            category: "verification_dod".into(),
            status: "done".into(),
            version: 4,
            target_device_id: None,
            evidence: String::new(),
            payload: json!({
                "action_taken":"approve_once", "config_mode":"replace",
                "applied_config":[{"id":"rust","task_type":"rust","rule":"Run tests"}]
            }),
        };
        let patch = db.sync_reviewed_pa_proposal("a", &proposal, 8).unwrap().unwrap();
        assert!(patch.replace);
        assert_eq!(patch.version, 1);
        assert!(db.sync_reviewed_pa_proposal("a", &proposal, 9).unwrap().is_none());
        assert!(db.pending_pa_configs("b", &Default::default()).unwrap().is_empty());
        let replay = db.pending_pa_configs("a", &Default::default()).unwrap();
        assert_eq!(replay, vec![patch]);
    }

    #[test]
    fn configuration_review_versions_are_account_scoped_and_compare_and_swap() {
        let (db, _) = StateDb::open(std::path::Path::new(":memory:")).unwrap();
        let proposal = PaGlobalProposal {
            id: "review-1".into(),
            category: "verification_dod".into(),
            status: "pending".into(),
            version: 4,
            target_device_id: None,
            evidence: "Verification was repeated".into(),
            payload: json!({"config": [{"id": "rust", "task_type": "rust", "rule": "Run tests"}]}),
        };
        db.0.lock()
            .execute(
                "INSERT INTO global_proposals(user_id, id, updated_at_ms, version, body_json)
             VALUES ('a', ?1, 0, ?2, ?3)",
                params![
                    proposal.id,
                    proposal.version,
                    serde_json::to_string(&proposal).unwrap()
                ],
            )
            .unwrap();
        let review = ReviewRequest {
            action: ReviewAction::ApproveOnce,
            note: None,
            expected_version: Some(4),
        };
        assert!(matches!(
            db.review_pa_proposal("b", &proposal.id, &review, 1)
                .unwrap(),
            ReviewResult::Missing
        ));
        let ReviewResult::Saved(updated, Some(patch)) = db
            .review_pa_proposal("a", &proposal.id, &review, 1)
            .unwrap()
        else {
            panic!("expected an approved configuration patch");
        };
        assert_eq!(updated.version, 5);
        assert_eq!(patch.kind, "pa-dod");
        assert_eq!(patch.version, 1);
        let empty = std::collections::BTreeMap::new();
        assert_eq!(db.pending_pa_configs("a", &empty).unwrap(), vec![patch]);
        assert!(db.pending_pa_configs("b", &empty).unwrap().is_empty());
        let applied = std::collections::BTreeMap::from([("pa-dod".into(), 1)]);
        assert!(db.pending_pa_configs("a", &applied).unwrap().is_empty());
        assert!(matches!(
            db.review_pa_proposal("a", &proposal.id, &review, 2)
                .unwrap(),
            ReviewResult::Conflict
        ));
    }
}
