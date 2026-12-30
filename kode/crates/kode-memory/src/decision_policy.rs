//! Owner-controlled policies. Model drafts never acquire execution authority.
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Domain {
    PlanApproval,
    DeliveryDod,
    ArchTradeoff,
    UxStyle,
    Tooling,
    ScopeBoundary,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Autonomy {
    #[serde(rename = "L1_auto")]
    Auto,
    #[serde(rename = "L2_pre_review")]
    Review,
    #[serde(rename = "L3_human_only")]
    Human,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Risk {
    Low,
    Medium,
}

#[derive(Clone, Default, Debug, Serialize, Deserialize)]
pub struct Stats {
    pub auto_applied: u64,
    pub user_endorsed: u64,
    pub user_overridden: u64,
    #[serde(default)]
    pub consecutive: u64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DecisionPolicy {
    pub policy_id: String,
    pub scope: String,
    pub domain: Domain,
    pub trigger_condition: String,
    pub decision_rule: String,
    pub autonomy: Autonomy,
    pub risk_ceiling: Risk,
    pub confidence: f64,
    pub evidence_refs: Vec<String>,
    pub paused: bool,
    pub stats: Stats,
    #[serde(default)]
    pub counterexamples: Vec<String>,
    #[serde(default)]
    pub candidate: bool,
}
pub type Policies = BTreeMap<String, DecisionPolicy>;
impl DecisionPolicy {
    pub fn draft(
        scope: String,
        domain: Domain,
        trigger: &str,
        rule: &str,
        why: &str,
        refs: Vec<String>,
    ) -> Result<Self> {
        ensure!(
            scope == "global"
                || ["project:", "bot:"].iter().any(|p| scope
                    .strip_prefix(p)
                    .is_some_and(|id| !id.trim().is_empty() && !id.contains(':'))),
            "invalid scope"
        );
        ensure!(
            !trigger.trim().is_empty()
                && !rule.trim().is_empty()
                && !why.trim().is_empty()
                && !refs.is_empty(),
            "missing basis"
        );
        Ok(Self {
            policy_id: format!("pol_{}", ulid::Ulid::new()),
            scope,
            domain,
            trigger_condition: trigger.to_owned(),
            decision_rule: format!("{rule}\nWhy: {why}"),
            autonomy: Autonomy::Review,
            risk_ceiling: Risk::Low,
            confidence: 0.5,
            evidence_refs: refs,
            paused: false,
            stats: Stats::default(),
            counterexamples: vec![],
            candidate: true,
        })
    }
    pub fn active(&self) -> bool {
        !self.paused && !self.candidate
    }
    pub fn matches(&self, bot: &str, project: Option<&str>, domain: Domain, trigger: &str) -> bool {
        self.active()
            && self.domain == domain
            && (self.scope == "global"
                || self.scope == format!("bot:{bot}")
                || Some(self.scope.as_str()) == project)
            && self.trigger_condition.trim() == trigger.trim()
    }
    pub fn can_promote(&self) -> bool {
        self.active()
            && self.domain != Domain::ScopeBoundary
            && self.autonomy == Autonomy::Review
            && self.stats.consecutive >= 3
            && self.stats.user_overridden == 0
    }
    pub fn endorse(&mut self) {
        self.stats.user_endorsed += 1;
        self.stats.consecutive += 1;
        self.confidence = (self.confidence + 0.1).min(1.0);
    }
    pub fn overturn(&mut self, note: &str) {
        self.stats.user_overridden += 1;
        self.stats.consecutive = 0;
        self.confidence = (self.confidence - 0.25).max(0.0);
        self.autonomy = Autonomy::Review;
        self.paused |= self.stats.user_overridden >= 2;
        if !note.trim().is_empty() {
            self.counterexamples.push(note.chars().take(2000).collect());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn policy_needs_owner_confirmation_and_loses_authority_immediately() {
        let mut p = DecisionPolicy::draft(
            "bot:a".into(),
            Domain::Tooling,
            "lint",
            "run lint",
            "fast",
            vec!["e".into()],
        )
        .unwrap();
        for _ in 0..3 {
            p.endorse();
        }
        assert!(!p.can_promote());
        p.candidate = false;
        assert!(p.can_promote());
        assert!(!p.matches("b", None, Domain::Tooling, "lint"));
        p.autonomy = Autonomy::Auto;
        p.overturn("too slow");
        assert_eq!(p.autonomy, Autonomy::Review);
        assert!(!p.can_promote());
        p.overturn("wrong");
        assert!(p.paused && !p.active());
    }
}
