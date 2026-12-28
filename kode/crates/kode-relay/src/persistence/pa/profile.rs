//! Atomic profile mutations and episode deletion.

use anyhow::Result;
use kode_relay_protocol::{PaCognitiveProfile, PaDodRule, PaPrivateScope, PaTasteProfile};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{de::DeserializeOwned, Deserialize, Serialize};

use super::super::StateDb;

#[derive(Deserialize)]
pub(crate) struct ProfilePatch {
    #[serde(default, alias = "version")]
    pub expected_version: Option<i64>,
    pub taste_meta: Option<kode_relay_protocol::PaTasteMeta>,
    pub taste_slots: Option<PaTasteProfile>,
    pub dod_rules: Option<Vec<PaDodRule>>,
    pub private_scopes: Option<Vec<PaPrivateScope>>,
}

pub(crate) enum ProfileUpdate {
    Saved(PaCognitiveProfile),
    Conflict,
    Invalid(&'static str),
}

fn records<T: DeserializeOwned>(db: &Connection, table: &str, user: &str) -> Result<Vec<T>> {
    let mut query = db.prepare(&format!(
        "SELECT body_json FROM {table} WHERE user_id = ?1 ORDER BY id"
    ))?;
    let mut out = Vec::new();
    for body in query.query_map([user], |row| row.get::<_, String>(0))? {
        out.push(serde_json::from_str(&body?)?);
    }
    Ok(out)
}

fn put(
    db: &Connection,
    table: &str,
    user: &str,
    id: &str,
    now: i64,
    value: &impl Serialize,
) -> Result<()> {
    db.execute(
        &format!(
            "INSERT INTO {table} (user_id, id, updated_at_ms, body_json)
             VALUES (?1, ?2, ?3, ?4) ON CONFLICT(user_id, id) DO UPDATE SET
                updated_at_ms = excluded.updated_at_ms, body_json = excluded.body_json"
        ),
        params![user, id, now, serde_json::to_string(value)?],
    )?;
    Ok(())
}

pub(super) fn read_episode_deletions(
    db: &Connection,
    user: &str,
    now: i64,
    profile: &mut PaCognitiveProfile,
) -> Result<()> {
    use kode_relay_protocol::{PaEpisodeTombstone, PA_EPISODE_TOMBSTONE_TTL_MS};
    let mut query = db.prepare(
        "SELECT episode_id, deleted_at_ms FROM pa_episode_tombstones
         WHERE user_id = ?1 AND deleted_at_ms >= ?2",
    )?;
    profile.episode_tombstones = query.query_map(
        params![user, now.saturating_sub(PA_EPISODE_TOMBSTONE_TTL_MS)],
        |row| Ok(PaEpisodeTombstone { episode_id: row.get(0)?, deleted_at_ms: row.get(1)? }),
    )?.collect::<rusqlite::Result<_>>()?;
    profile.episodes_cleared_before_ms = db.query_row(
        "SELECT cleared_before_ms FROM pa_episode_clear_watermarks WHERE user_id = ?1",
        [user],
        |row| row.get(0),
    ).optional()?;
    Ok(())
}

fn read(db: &Connection, user: &str) -> Result<PaCognitiveProfile> {
    let mut profile = PaCognitiveProfile::default();
    for slots in records::<PaTasteProfile>(db, "pa_taste_slots", user)? {
        profile.taste_slots.extend(slots);
    }
    for meta in records::<kode_relay_protocol::PaTasteMeta>(db, "pa_taste_meta", user)? {
        profile.taste_meta.extend(meta);
    }
    profile.dod_rules = records(db, "pa_dod_rules", user)?;
    profile.private_scopes = records(db, "pa_private_scopes", user)?;
    profile.active_threads = records(db, "pa_threads", user)?;
    profile.episodes = records(db, "pa_episodes", user)?;
    read_episode_deletions(db, user, crate::now_ms() as i64, &mut profile)?;
    profile.version = db
        .query_row(
            "SELECT version FROM pa_profile_versions WHERE user_id = ?1",
            [user],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or(0);
    Ok(profile)
}

fn bump(db: &Connection, user: &str) -> Result<()> {
    db.execute(
        "INSERT INTO pa_profile_versions (user_id, version) VALUES (?1, 1)
         ON CONFLICT(user_id) DO UPDATE SET version = version + 1",
        [user],
    )?;
    Ok(())
}

impl StateDb {
    pub(crate) fn read_pa_profile(&self, user: &str) -> Result<PaCognitiveProfile> {
        read(&self.0.lock(), user)
    }

    pub(crate) fn update_pa_profile(
        &self,
        user: &str,
        now: i64,
        patch: ProfilePatch,
    ) -> Result<ProfileUpdate> {
        let mut db = self.0.lock();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut profile = read(&tx, user)?;
        if patch.expected_version.is_some_and(|v| v != profile.version) {
            return Ok(ProfileUpdate::Conflict);
        }
        if let Some(meta) = patch.taste_meta {
            for (key, value) in meta {
                if value.source == kode_relay_protocol::PaRuleSource::Auto
                    && profile.taste_meta.get(&key).is_some_and(|old| old.locked)
                    && patch.taste_slots.as_ref().and_then(|s| s.get(&key)).is_some_and(|v| Some(v) != profile.taste_slots.get(&key)) {
                    return Ok(ProfileUpdate::Invalid("Locked preference"));
                }
                profile.taste_meta.insert(key, value);
            }
            put(&tx, "pa_taste_meta", user, "meta", now, &profile.taste_meta)?;
        }
        if let Some(slots) = patch.taste_slots {
            profile.taste_slots.extend(slots);
            if let Err(error) = PaCognitiveProfile::validate_taste_slots(&profile.taste_slots) {
                return Ok(ProfileUpdate::Invalid(error));
            }
            for (slot, value) in profile.taste_slots {
                let key = serde_json::to_string(&slot)?;
                put(
                    &tx,
                    "pa_taste_slots",
                    user,
                    &key,
                    now,
                    &PaTasteProfile::from([(slot, value)]),
                )?;
            }
        }
        if let Some(rules) = patch.dod_rules {
            if rules.iter().any(|r| {
                r.id.trim().is_empty() || r.task_type.trim().is_empty() || r.rule.trim().is_empty()
            }) {
                return Ok(ProfileUpdate::Invalid(
                    "DoD rules require an id, task type, and rule",
                ));
            }
            for rule in &rules {
                if rule.meta.as_ref().is_some_and(|m| m.source == kode_relay_protocol::PaRuleSource::Auto)
                    && profile.dod_rules.iter().any(|old| old.id == rule.id
                        && old.meta.as_ref().is_some_and(|m| m.locked) && old.rule != rule.rule) {
                    return Ok(ProfileUpdate::Invalid("Locked DoD rule"));
                }
            }
            tx.execute("DELETE FROM pa_dod_rules WHERE user_id = ?1", [user])?;
            for rule in rules {
                put(&tx, "pa_dod_rules", user, &rule.id, now, &rule)?;
            }
        }
        if let Some(scopes) = patch.private_scopes {
            for scope in scopes {
                if scope.scope_id.trim().is_empty() {
                    return Ok(ProfileUpdate::Invalid("private scope id is required"));
                }
                let key = serde_json::to_string(&(scope.scope_kind, &scope.scope_id))?;
                put(&tx, "pa_private_scopes", user, &key, now, &scope)?;
            }
        }
        bump(&tx, user)?;
        let profile = read(&tx, user)?;
        tx.commit()?;
        Ok(ProfileUpdate::Saved(profile))
    }

    pub(crate) fn delete_pa_episodes(
        &self,
        user: &str,
        id: Option<&str>,
        now: i64,
    ) -> Result<usize> {
        let mut db = self.0.lock();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(id) = id {
            tx.execute(
                "INSERT INTO pa_episode_tombstones VALUES (?1, ?2, ?3)
                 ON CONFLICT(user_id, episode_id) DO UPDATE SET
                 deleted_at_ms = MAX(deleted_at_ms, excluded.deleted_at_ms)",
                params![user, id, now],
            )?;
        } else {
            tx.execute(
                "INSERT INTO pa_episode_tombstones (user_id, episode_id, deleted_at_ms)
                 SELECT user_id, id, ?2 FROM pa_episodes WHERE user_id = ?1
                 ON CONFLICT(user_id, episode_id) DO UPDATE SET
                 deleted_at_ms = MAX(deleted_at_ms, excluded.deleted_at_ms)",
                params![user, now],
            )?;
            tx.execute(
                "INSERT INTO pa_episode_clear_watermarks VALUES (?1, ?2)
                 ON CONFLICT(user_id) DO UPDATE SET
                 cleared_before_ms = MAX(cleared_before_ms, excluded.cleared_before_ms)",
                params![user, now],
            )?;
        }
        tx.execute(
            "DELETE FROM pa_episode_tombstones WHERE user_id = ?1 AND deleted_at_ms < ?2",
            params![user, now.saturating_sub(kode_relay_protocol::PA_EPISODE_TOMBSTONE_TTL_MS)],
        )?;
        let deleted = tx.execute(
            "DELETE FROM pa_episodes WHERE user_id = ?1 AND (?2 IS NULL OR id = ?2)",
            params![user, id],
        )?;
        if deleted > 0 {
            let threads = records::<kode_relay_protocol::PaActiveThread>(&tx, "pa_threads", user)?;
            for mut thread in threads {
                let before = thread.episode_ids.len();
                thread
                    .episode_ids
                    .retain(|episode| id.is_some_and(|id| id != episode));
                if before == thread.episode_ids.len() {
                    continue;
                }
                if thread.episode_ids.is_empty() {
                    tx.execute(
                        "DELETE FROM pa_threads WHERE user_id = ?1 AND id = ?2",
                        params![user, thread.id],
                    )?;
                } else {
                    put(&tx, "pa_threads", user, &thread.id, now, &thread)?;
                }
            }
        }
        bump(&tx, user)?;
        tx.commit()?;
        Ok(deleted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kode_relay_protocol::PaTasteSlot;

    #[test]
    fn profile_patch_is_account_scoped_and_fenced_by_version() {
        let (db, _) = StateDb::open(std::path::Path::new(":memory:")).unwrap();
        let patch = || ProfilePatch {
            expected_version: Some(0),
            taste_meta: None,
            taste_slots: Some(PaTasteProfile::from([(
                PaTasteSlot::UiVisual,
                "Muted".into(),
            )])),
            dod_rules: None,
            private_scopes: None,
        };
        let ProfileUpdate::Saved(profile) = db.update_pa_profile("a", 42, patch()).unwrap() else {
            panic!("first profile update should succeed");
        };
        assert_eq!(profile.version, 1);
        assert_eq!(profile.taste_slots.len(), 8);
        assert!(matches!(
            db.update_pa_profile("a", 43, patch()).unwrap(),
            ProfileUpdate::Conflict
        ));
        assert_eq!(
            db.read_pa_profile("b").unwrap(),
            PaCognitiveProfile::default()
        );
    }
}

// Restore a lost account snapshot without replaying approvals or creating a new
// configuration revision. A concurrent user edit always wins the version fence.
impl StateDb {
    pub(crate) fn restore_pa_snapshot(
        &self,
        user: &str,
        now: i64,
        p: &PaCognitiveProfile,
        proposals: &[kode_relay_protocol::PaGlobalProposal],
    ) -> Result<()> {
        let mut db = self.0.lock();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if read(&tx, user)?.version == 0 && p.version > 0 {
            PaCognitiveProfile::validate_taste_slots(&p.taste_slots).map_err(anyhow::Error::msg)?;
            put(&tx, "pa_taste_meta", user, "meta", now, &p.taste_meta)?;
            for (slot, value) in &p.taste_slots {
                put(
                    &tx,
                    "pa_taste_slots",
                    user,
                    &serde_json::to_string(slot)?,
                    now,
                    &PaTasteProfile::from([(*slot, value.clone())]),
                )?;
            }
            for rule in &p.dod_rules {
                anyhow::ensure!(
                    !rule.id.trim().is_empty()
                        && !rule.task_type.trim().is_empty()
                        && !rule.rule.trim().is_empty()
                );
                put(&tx, "pa_dod_rules", user, &rule.id, now, rule)?;
            }
            for scope in &p.private_scopes {
                anyhow::ensure!(!scope.scope_id.trim().is_empty());
                put(
                    &tx,
                    "pa_private_scopes",
                    user,
                    &serde_json::to_string(&(scope.scope_kind, &scope.scope_id))?,
                    now,
                    scope,
                )?;
            }
            tx.execute(
                "INSERT OR REPLACE INTO pa_profile_versions VALUES (?1,?2)",
                params![user, p.version],
            )?;
        }
        for t in &p.episode_tombstones {
            if t.deleted_at_ms < now - kode_relay_protocol::PA_EPISODE_TOMBSTONE_TTL_MS {
                continue;
            }
            tx.execute("INSERT INTO pa_episode_tombstones VALUES (?1,?2,?3) ON CONFLICT(user_id,episode_id) DO UPDATE SET deleted_at_ms=MAX(deleted_at_ms,excluded.deleted_at_ms)",params![user,t.episode_id,t.deleted_at_ms.min(now)])?;
            tx.execute(
                "DELETE FROM pa_episodes WHERE user_id=?1 AND id=?2",
                params![user, t.episode_id],
            )?;
        }
        if let Some(clear) = p.episodes_cleared_before_ms {
            tx.execute("INSERT INTO pa_episode_clear_watermarks VALUES (?1,?2) ON CONFLICT(user_id) DO UPDATE SET cleared_before_ms=MAX(cleared_before_ms,excluded.cleared_before_ms)",params![user,clear.min(now)])?;
            tx.execute("DELETE FROM pa_episodes WHERE user_id=?1 AND json_extract(body_json,'$.timestamp_ms')<=?2",params![user,clear.min(now)])?;
        }
        for row in proposals {
            anyhow::ensure!(row.id.starts_with("task-") && kode_protocol::valid_id(&row.id));
            tx.execute("INSERT INTO global_proposals(user_id,id,updated_at_ms,version,body_json) VALUES (?1,?2,?3,?4,?5)
            ON CONFLICT(user_id,id) DO UPDATE SET version=excluded.version,updated_at_ms=excluded.updated_at_ms,body_json=excluded.body_json
            WHERE global_proposals.version<excluded.version AND json_extract(global_proposals.body_json,'$.status')='pending'",
            params![user,row.id,now,row.version,{
                let mut value=serde_json::to_value(row)?;
                value["mirrored_task"]=serde_json::Value::Bool(true);
                value.to_string()
            }])?;
        }
        tx.commit()?;
        Ok(())
    }
}
