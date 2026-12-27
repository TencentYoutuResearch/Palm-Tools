//! Owner-approved PA preferences use the regular vault and review pipeline.

use super::ProposalDetails;
use super::{Kind, MemoryStore, ProposeResult, Scope, Verdict};
use anyhow::{bail, Result};
use kode_relay_protocol::{PaCognitiveProfile, PaDodRule, PaTasteProfile, PaTasteSlot};
use rusqlite::OptionalExtension;

impl MemoryStore {
    /// Read the effective PA preference and verification facts for task dispatch.
    pub fn pa_dispatch_rules(&self, task_type: Option<&str>) -> Result<Vec<String>> {
        let mut rules = Vec::new();
        for slot in PaTasteSlot::ALL {
            let name = serde_json::to_value(slot)?;
            let name = name.as_str().expect("PA slot serializes as a string");
            if let Some((_, body)) = self.current_pa_rule(&format!("pa_taste:{name}"), None)? {
                if !body.trim().is_empty() {
                    rules.push(format!("- {name}: {body}"));
                }
            }
        }
        if let Some(task_type) = task_type {
            let mut statement = self.conn.prepare(
                "SELECT body FROM facts WHERE scope = 'shared' AND kind = 'invariant'
                 AND subsystem = 'pa_dod' AND deprecated = 0 ORDER BY title, id",
            )?;
            for body in statement.query_map([], |row| row.get::<_, String>(0))? {
                let rule: PaDodRule = serde_json::from_str(&body?)?;
                if rule.task_type == task_type {
                    rules.push(format!("- Verification: {}", rule.rule));
                }
            }
        }
        Ok(rules)
    }

    /// Apply one slot that the owner explicitly edited in the PA profile.
    pub fn save_pa_taste(&mut self, slot: PaTasteSlot, body: &str) -> Result<String> {
        let slot_name = serde_json::to_value(slot)?;
        let slot_name = slot_name.as_str().expect("PA slot serializes as a string");
        let mut profile = PaTasteProfile::new();
        for candidate in PaTasteSlot::ALL {
            let name = serde_json::to_value(candidate)?;
            let subsystem = format!("pa_taste:{}", name.as_str().expect("PA slot name"));
            if let Some((_, value)) = self.current_pa_rule(&subsystem, None)? {
                profile.insert(candidate, value);
            }
        }
        profile.insert(slot, body.to_owned());
        PaCognitiveProfile::validate_taste_slots(&profile).map_err(anyhow::Error::msg)?;
        self.save_pa_rule(
            Kind::Preference,
            &format!("pa_taste:{slot_name}"),
            slot_name,
            body,
            None,
        )
    }

    /// Apply a verification rule that the owner approved.
    pub fn save_pa_dod(&mut self, rule: &PaDodRule) -> Result<String> {
        if rule.id.trim().is_empty() || rule.task_type.trim().is_empty() {
            bail!("DoD rule ID and task type are required");
        }
        let title = format!("PA DoD {}", rule.id);
        self.save_pa_rule(
            Kind::Invariant,
            "pa_dod",
            &title,
            &serde_json::to_string(rule)?,
            Some(&title),
        )
    }

    /// Reconcile owner-approved PA rules with the authoritative account profile.
    pub fn sync_pa_profile(&mut self, profile: &PaCognitiveProfile) -> Result<()> {
        PaCognitiveProfile::validate_taste_slots(&profile.taste_slots)
            .map_err(anyhow::Error::msg)?;
        for slot in PaTasteSlot::ALL {
            let value = profile.taste_slots.get(&slot).map(String::as_str).unwrap_or("");
            if value.is_empty() {
                let name = serde_json::to_value(slot)?;
                let name = name.as_str().expect("PA slot name");
                if let Some((id, _)) = self.current_pa_rule(&format!("pa_taste:{name}"), None)? {
                    self.deprecate(&id, "Removed from the PA account profile")?;
                }
            }
        }
        let removed = {
            let mut stmt = self.conn.prepare(
                "SELECT id, body FROM facts WHERE scope = 'shared'
                 AND subsystem = 'pa_dod' AND deprecated = 0",
            )?;
            let mut rows = stmt.query([])?;
            let mut removed = Vec::<String>::new();
            while let Some(row) = rows.next()? {
                let body: String = row.get(1)?;
                let rule: PaDodRule = serde_json::from_str(&body)?;
                if !profile.dod_rules.iter().any(|current| current.id == rule.id) {
                    removed.push(row.get(0)?);
                }
            }
            removed
        };
        for id in removed {
            self.deprecate(&id, "Removed from the PA account profile")?;
        }
        for (slot, value) in &profile.taste_slots {
            if !value.is_empty() {
                self.save_pa_taste(*slot, value)?;
            }
        }
        for rule in &profile.dod_rules {
            self.save_pa_dod(rule)?;
        }
        Ok(())
    }

    fn current_pa_rule(
        &self,
        subsystem: &str,
        title: Option<&str>,
    ) -> Result<Option<(String, String)>> {
        Ok(self
            .conn
            .query_row(
                "SELECT id, body FROM facts
             WHERE scope = 'shared' AND subsystem = ?1 AND deprecated = 0
               AND (?2 IS NULL OR title = ?2)
             ORDER BY created_ts DESC, id DESC LIMIT 1",
                (subsystem, title),
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?)
    }

    fn save_pa_rule(
        &mut self,
        kind: Kind,
        subsystem: &str,
        title: &str,
        body: &str,
        match_title: Option<&str>,
    ) -> Result<String> {
        let previous = self.current_pa_rule(subsystem, match_title)?;
        if let Some((id, previous_body)) = &previous {
            if previous_body == body {
                return Ok(id.clone());
            }
        }
        let proposal = self.propose_with_details(
            "pa-profile",
            None,
            Scope::Shared,
            body,
            Vec::new(),
            previous.map(|(id, _)| id),
            None,
            Some("Owner-approved PA profile update".into()),
            true,
            Some(kind),
            Some(title.into()),
            ProposalDetails {
                subsystem: Some(subsystem.into()),
                ..Default::default()
            },
        )?;
        let ProposeResult::Accepted { id } = proposal else {
            bail!("PA profile change was not accepted by the vault");
        };
        self.review(&id, Verdict::Approve)?;
        Ok(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replacing_a_taste_slot_archives_the_old_fact() {
        let directory = tempfile::tempdir().unwrap();
        let mut store = MemoryStore::open(directory.path()).unwrap();
        let slot = PaTasteSlot::UiVisual;
        let old = store
            .save_pa_taste(slot, "Use a pale blue background")
            .unwrap();
        let new = store
            .save_pa_taste(slot, "Use a light gray background")
            .unwrap();
        let (deprecated, supersedes): (bool, Option<String>) = store
            .conn
            .query_row(
                "SELECT deprecated, (SELECT supersedes FROM facts WHERE id = ?2)
             FROM facts WHERE id = ?1",
                (&old, &new),
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert!(deprecated);
        assert_eq!(supersedes, Some(old));
    }
}
