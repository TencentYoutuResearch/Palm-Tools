//! Dual-write consistency between the shared vault and a backend's own
//! file-based memory index (`MEMORY.md`). The two stores are kept on purpose:
//! the vault is shared by every agent, the index belongs to one backend. A
//! rule the user stated should exist in both, so this module reports the rules
//! that exist in only one of them instead of merging the stores.
use crate::store::{MemoryStore, SearchHit};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// One line of a backend memory index: `- [Title](file.md) — short hint`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexEntry {
    pub title: String,
    pub file: String,
    pub hint: String,
}

/// An index entry and the vault note that states the same rule.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ParityMatch {
    pub index_title: String,
    pub fact_id: String,
    pub similarity: f32,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ParityReport {
    pub index_total: usize,
    pub vault_total: usize,
    pub matched: Vec<ParityMatch>,
    /// Rules the backend kept to itself. Propose them to the vault.
    pub index_only: Vec<IndexEntry>,
    /// User-stated rules in the vault that the backend's index does not list yet.
    pub vault_only: Vec<SearchHit>,
}

impl ParityReport {
    pub fn is_consistent(&self) -> bool {
        self.index_only.is_empty() && self.vault_only.is_empty()
    }
}

/// Parse the `- [title](file) — hint` lines of a `MEMORY.md` index.
pub fn parse_memory_index(markdown: &str) -> Vec<IndexEntry> {
    markdown
        .lines()
        .filter_map(|line| {
            let rest = line.trim().strip_prefix("- [")?;
            let (title, rest) = rest.split_once("](")?;
            let (file, tail) = rest.split_once(')')?;
            let hint = tail
                .trim_start_matches([' ', '-', '—', '–'])
                .trim()
                .to_owned();
            (!title.trim().is_empty() && !file.trim().is_empty()).then(|| IndexEntry {
                title: title.trim().to_owned(),
                file: file.trim().to_owned(),
                hint,
            })
        })
        .collect()
}

/// How much of an index entry must reappear in a note before they count as the
/// same rule. Index hints are short, so this is a coverage, not a similarity.
const MATCH_COVERAGE: f32 = 0.6;

impl MemoryStore {
    /// Compare the vault with a backend index. With no scopes every scope takes
    /// part; a backend's own scope limits the check to what that backend owns.
    pub fn parity(&self, entries: &[IndexEntry], scopes: &[String]) -> Result<ParityReport> {
        let notes = self.norm_notes(scopes)?;
        let texts: Vec<String> = notes
            .iter()
            .map(|note| {
                format!(
                    "{} {}",
                    note.title.as_deref().unwrap_or_default(),
                    note.snippet.chars().take(240).collect::<String>()
                )
            })
            .collect();
        let mut report = ParityReport {
            index_total: entries.len(),
            vault_total: notes.len(),
            ..Default::default()
        };
        let mut claimed: HashSet<usize> = HashSet::new();
        for entry in entries {
            // The title names the rule; the hint explains it and often uses
            // words the vault note does not share.
            let needle = if entry
                .title
                .chars()
                .any(|c: char| c.is_whitespace() || c.is_whitespace())
            {
                entry.title.clone()
            } else {
                format!("{} {}", entry.title, entry.hint)
            };
            let best = texts
                .iter()
                .enumerate()
                .map(|(index, text)| (index, crate::store::similarity_coverage(&needle, text)))
                .max_by(|a, b| a.1.total_cmp(&b.1).then_with(|| b.0.cmp(&a.0)));
            match best {
                Some((index, coverage)) if coverage >= MATCH_COVERAGE => {
                    claimed.insert(index);
                    report.matched.push(ParityMatch {
                        index_title: entry.title.clone(),
                        fact_id: notes[index].id.clone(),
                        similarity: coverage,
                    });
                }
                _ => report.index_only.push(entry.clone()),
            }
        }
        report.vault_only = notes
            .into_iter()
            .enumerate()
            .filter(|(index, _)| !claimed.contains(index))
            .map(|(_, note)| note)
            .collect();
        Ok(report)
    }
}

/// Short, stable lines for the CLI and the daily summary. Long lists are cut;
/// the JSON report always carries every row.
pub fn render(report: &ParityReport) -> String {
    const SHOWN: usize = 20;
    let mut out = format!(
        "双写一致性:索引 {} 条,记忆库规范 {} 条,一致 {} 条,仅索引 {} 条,仅记忆库 {} 条",
        report.index_total,
        report.vault_total,
        report.matched.len(),
        report.index_only.len(),
        report.vault_only.len()
    );
    for entry in report.index_only.iter().take(SHOWN) {
        out.push_str(&format!(
            "\n  仅索引  [{}]({}) {}  → 用 memory_propose 送入记忆库",
            entry.title, entry.file, entry.hint
        ));
    }
    for note in report.vault_only.iter().take(SHOWN) {
        out.push_str(&format!(
            "\n  仅记忆库 {} [{}] {}  → 在本地 MEMORY.md 补一行索引",
            note.id,
            note.kind,
            note.snippet.lines().next().unwrap_or_default()
        ));
    }
    for (label, hidden) in [
        ("仅索引", report.index_only.len().saturating_sub(SHOWN)),
        ("仅记忆库", report.vault_only.len().saturating_sub(SHOWN)),
    ] {
        if hidden > 0 {
            out.push_str(&format!("\n  {label} … 还有 {hidden} 条"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Kind, Scope};

    const INDEX: &str = "- [One PR per direction](one-pr-per-direction.md) — 用户 12-18 要求一个大方向只开一个 PR，派单时写明\n\
        - [Release Note 与 PR 用英文](release-pr-english-only.md) — 用户 12-17 明确要求并说「记住」\n\
        - [Kode bridge local API](kode-bridge-local-api.md) — URL/token file location, worktree endpoints\n\
        \n- [Worktree cleanup through Kode plugin](worktree-cleanup.md) — use the bridge cleanup API, never manual git removal\n";

    #[test]
    fn index_lines_parse_titles_files_and_hints() {
        let entries = parse_memory_index(INDEX);
        assert_eq!(entries.len(), 4);
        assert_eq!(entries[0].title, "One PR per direction");
        assert_eq!(entries[0].file, "one-pr-per-direction.md");
        assert!(entries[0].hint.starts_with("用户 12-18"));
        assert_eq!(
            entries[2].hint,
            "URL/token file location, worktree endpoints"
        );
        assert!(parse_memory_index("plain prose\n- not a link").is_empty());
    }

    #[test]
    fn same_rule_on_both_sides_matches_and_each_side_reports_what_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = MemoryStore::open(dir.path()).unwrap();
        store
            .write_for_test_full(
                "bot:bot_demo",
                None,
                Scope::Bot("bot_demo".into()),
                "一个大方向只开一个 PR（One PR per direction）。用户 12-18 要求，派单时写明。",
                vec![],
                Some(0.9),
                Kind::Invariant,
                None,
                vec![],
                vec![],
            )
            .unwrap();
        let english = store
            .write_for_test_full(
                "bot:bot_demo",
                None,
                Scope::Bot("bot_demo".into()),
                "Release Note 与 PR 一律使用英文。",
                vec![],
                Some(0.9),
                Kind::Invariant,
                None,
                vec![],
                vec![],
            )
            .unwrap();
        // A gotcha is not a rule the backend must keep for itself.
        store
            .write_for_test_full(
                "bot:bot_demo",
                None,
                Scope::Bot("bot_demo".into()),
                "Kode bridge local API URL/token file location and worktree endpoints",
                vec![],
                Some(0.9),
                Kind::Gotcha,
                None,
                vec![],
                vec![],
            )
            .unwrap();
        let local = store
            .write_for_test_full(
                "bot:bot_demo",
                None,
                Scope::Bot("bot_demo".into()),
                "本地测试前先 unset KODE_* 环境变量。",
                vec![],
                Some(0.9),
                Kind::Invariant,
                None,
                vec![],
                vec![],
            )
            .unwrap();
        let report = store.parity(&parse_memory_index(INDEX), &[]).unwrap();
        assert_eq!(report.index_total, 4);
        assert_eq!(report.vault_total, 3);
        let matched: Vec<_> = report
            .matched
            .iter()
            .map(|m| m.index_title.as_str())
            .collect();
        assert_eq!(
            matched,
            ["One PR per direction", "Release Note 与 PR 用英文"]
        );
        let only_index: Vec<_> = report.index_only.iter().map(|e| e.title.as_str()).collect();
        assert_eq!(
            only_index,
            [
                "Kode bridge local API",
                "Worktree cleanup through Kode plugin"
            ]
        );
        assert_eq!(
            report
                .vault_only
                .iter()
                .map(|n| n.id.as_str())
                .collect::<Vec<_>>(),
            [local.as_str()]
        );
        assert!(!report.is_consistent());
        assert_eq!(report.matched[1].fact_id, english);

        // The check can be narrowed to one scope.
        let foreign = store
            .write_for_test_full(
                "bot:bot_other",
                None,
                Scope::Bot("bot_other".into()),
                "Worktree cleanup goes through the bridge cleanup API, never manual git removal",
                vec![],
                Some(0.9),
                Kind::Invariant,
                None,
                vec![],
                vec![],
            )
            .unwrap();
        let own = store
            .parity(&parse_memory_index(INDEX), &["bot:bot_demo".into()])
            .unwrap();
        assert_eq!(own.vault_total, 3);
        assert!(own
            .index_only
            .iter()
            .any(|e| e.title.starts_with("Worktree cleanup")));
        let all = store.parity(&parse_memory_index(INDEX), &[]).unwrap();
        assert!(all.matched.iter().any(|m| m.fact_id == foreign));
        let text = render(&all);
        assert!(text.contains("仅索引") && text.contains("仅记忆库"));
    }
}
