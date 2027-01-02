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
    #[serde(default)]
    pub promotion_muted: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DecisionPolicy {
    pub policy_id: String,
    pub scope: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_bot_id: Option<String>,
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
/// Only discard task context for drafts. Never broaden the live execution matcher.
pub fn action_pattern(title: &str) -> String {
    let title = title.to_lowercase();
    let intent = title.rsplit(['：', ':', '】']).next().unwrap_or("").trim();
    let normalized = intent
        .replace("运行测试", "执行测试")
        .replace("跑测试", "执行测试")
        .replace("代码格式化", "格式化")
        .replace("格式化工具", "格式化")
        .replace("切换模型", "选择模型");
    if [
        "格式化",
        "执行测试",
        "选择模型",
        "补充证据",
        "拆分计划",
        "run tests",
        "formatter",
    ]
    .iter()
    .any(|v| normalized.contains(v))
    {
        normalized
    } else {
        title
    }
}

/// Match conservative paraphrases, preserving option names, numbers and negation.
/// Shared by journal grouping and live authorization so a draft can be replayed.
pub fn same_trigger(a: &str, b: &str) -> bool {
    use std::collections::BTreeSet;
    fn terms(text: &str) -> BTreeSet<String> {
        let mut normalized = text.to_lowercase();
        for filler in [
            "请选择",
            "选择",
            "还是",
            "工具",
            "选用",
            "选",
            "代码",
            "请问",
        ] {
            normalized = normalized.replace(filler, " ");
        }
        normalized
            .trim_end_matches('.')
            .split(|c: char| c.is_whitespace() || "？，。,?:：".contains(c))
            .filter(|s| {
                !matches!(
                    *s,
                    "" | "选" | "还是" | "the" | "which" | "should" | "we" | "or"
                )
            })
            .map(String::from)
            .collect()
    }
    if a.trim() == b.trim() {
        return !a.trim().is_empty();
    }
    let (left, right) = (terms(a), terms(b));
    // Never infer consent from changed options, environments or polarity.
    let shared = left.intersection(&right).count();
    shared >= 2
        && shared * 4 >= left.union(&right).count() * 3
        && left.symmetric_difference(&right).all(|s| {
            matches!(
                s.as_str(),
                "use" | "choose" | "select" | "tool" | "please" | "选择" | "工具" | "请"
            )
        })
}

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
        let target_bot_id = scope.strip_prefix("bot:").map(str::to_owned);
        Ok(Self {
            policy_id: format!("pol_{}", ulid::Ulid::new()),
            scope,
            target_bot_id,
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
            && self.target_bot_id.as_deref().is_none_or(|id| id == bot)
            && self.domain == domain
            && (self.scope == "global"
                || self.scope == format!("bot:{bot}")
                || Some(self.scope.as_str()) == project)
            && same_trigger(&self.trigger_condition, trigger)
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
    pub fn record_boundary(&mut self, note: &str) {
        self.stats.consecutive = 0;
        let note = note.trim().chars().take(2000).collect::<String>();
        if !note.is_empty() && !self.counterexamples.contains(&note) {
            self.counterexamples.push(note);
        }
    }
    pub fn overturn(&mut self, note: &str) {
        self.stats.user_overridden += 1;
        self.stats.consecutive = 0;
        self.confidence = (self.confidence - 0.25).max(0.0);
        self.autonomy = Autonomy::Review;
        self.paused |= self.stats.user_overridden >= 2;
        self.record_boundary(note);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn similar_questions_keep_scope_option_and_polarity_boundaries() {
        let mut p = DecisionPolicy::draft(
            "project:demo".into(),
            Domain::Tooling,
            "格式化工具选 rustfmt 还是 skip",
            "rustfmt",
            "standard",
            vec!["test".into()],
        )
        .unwrap();
        p.candidate = false;
        let q = "代码格式化选 rustfmt 还是 skip";
        assert!(p.matches("bot", Some("project:demo"), Domain::Tooling, q));
        assert!(!p.matches("bot", Some("project:other"), Domain::Tooling, q));
        assert!(!p.matches("bot", Some("project:demo"), Domain::PlanApproval, q));
        for other in [
            "不要格式化选 rustfmt 还是 skip",
            "代码格式化选 prettier 还是 skip",
            "检查选 rustfmt 还是 skip",
        ] {
            assert!(!same_trigger(q, other));
        }
    }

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
