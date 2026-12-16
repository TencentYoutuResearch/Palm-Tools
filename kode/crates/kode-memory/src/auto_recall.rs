//! Shared, silent recall for both session paths. TUI/PTY hooks and DSH/ACP
//! runtimes call the same policy: high-confidence gotcha/invariant facts only,
//! one to three items, session-level `recall_seen` dedupe, bounded output.
//!
//! This is deliberately not an MCP tool: an agent must not be able to request
//! context injection on demand, and the prompt text never contains raw queries.

use super::*;
use std::collections::HashSet;
use std::path::Path;

/// Calibrated on the offline baseline: lexical scores saturate near 0.5, so a
/// literal 0.60 would suppress almost every relevant rule. Combined with the
/// confidence floor this is the high-precision operating point.
pub const AUTO_RECALL_MIN_SCORE: f32 = 0.42;
pub const AUTO_RECALL_MIN_CONFIDENCE: f32 = 0.75;
pub const AUTO_RECALL_MAX_ITEMS: usize = 3;
/// Compact text, not a tokenizer's worth of context.
const AUTO_RECALL_BUDGET_BYTES: usize = 900;

impl MemoryStore {
    /// Ranked, deduplicated high-confidence hits for one prompt. Uses the same
    /// scoped lexical pool as `memory_search`, but never logs a `search` event:
    /// exposure is recorded once through `record_recall` (the 30d dedupe table).
    pub fn auto_recall(
        &mut self,
        scopes: &[String],
        query: &str,
        current_path: Option<&str>,
        session_id: &str,
        limit: usize,
    ) -> Result<Vec<SearchHit>> {
        let limit = limit.clamp(1, AUTO_RECALL_MAX_ITEMS);
        if query.trim().is_empty() || session_id.is_empty() {
            return Ok(Vec::new());
        }
        // One silent push per (session, prompt). Without this, a repeated
        // prompt would walk further down the candidate pool and inject more
        // rules for the exact same question.
        let key = prompt_key(query);
        let fresh = self.conn.execute(
            "INSERT OR IGNORE INTO auto_recall_prompts(session_id, query_key, ts) VALUES (?1, ?2, ?3)",
            params![session_id, key, now_secs() as i64],
        )? == 1;
        if !fresh {
            return Ok(Vec::new());
        }
        let candidates = self.scoped_hits(scopes, query, current_path, limit * 3)?;
        let seen: HashSet<String> = {
            let mut stmt = self
                .conn
                .prepare_cached("SELECT fact_id FROM recall_seen WHERE session_id = ?1")?;
            let seen = stmt
                .query_map([session_id], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<HashSet<_>>>()?;
            seen
        };
        let mut hits = Vec::new();
        for hit in candidates {
            if hits.len() >= limit {
                break;
            }
            if hit.score < AUTO_RECALL_MIN_SCORE
                || hit.confidence < AUTO_RECALL_MIN_CONFIDENCE
                || seen.contains(&hit.id)
                || !matches!(hit.kind.as_str(), "gotcha" | "invariant")
                || self.fact_health(&hit.id)?.needs_review
            {
                continue;
            }
            hits.push(hit);
        }
        if !hits.is_empty() {
            let ids: Vec<String> = hits.iter().map(|hit| hit.id.clone()).collect();
            self.record_recall(session_id, &ids, None, scopes.first().map(String::as_str))?;
        }
        Ok(hits)
    }
}

fn prompt_key(query: &str) -> String {
    let normalized = query.trim().to_lowercase();
    let hash = normalized.bytes().fold(0xcbf29ce484222325_u64, |acc, byte| {
        (acc ^ u64::from(byte)).wrapping_mul(0x100000001b3)
    });
    format!("{hash:016x}")
}

/// One-shot helper for short-lived hook processes. Returns `None` when there is
/// nothing worth injecting, so callers can stay silent with zero token cost.
pub fn auto_recall_text(
    root: &Path,
    scopes: &[String],
    query: &str,
    current_path: Option<&str>,
    session_id: &str,
) -> Result<Option<String>> {
    let mut store = MemoryStore::open_index_only(root)?;
    let hits = store.auto_recall(scopes, query, current_path, session_id, AUTO_RECALL_MAX_ITEMS)?;
    if hits.is_empty() {
        return Ok(None);
    }
    let mut lines = String::from("<kode-memory-auto-recall>\n");
    for hit in &hits {
        let title = hit.title.as_deref().unwrap_or("").trim();
        let snippet = hit.snippet.trim();
        let text = if title.is_empty() {
            snippet.to_owned()
        } else {
            format!("{title}: {snippet}")
        };
        let line = format!("- [{}] {}\n", hit.id, text.replace('\n', " "));
        if lines.len() + line.len() > AUTO_RECALL_BUDGET_BYTES {
            break;
        }
        lines.push_str(&line);
    }
    lines.push_str("</kode-memory-auto-recall>");
    (lines.len() > "<kode-memory-auto-recall>\n</kode-memory-auto-recall>".len())
        .then_some(lines)
        .map(Ok)
        .transpose()
}

/// Cheap active-file hints for prompt-time recall. An explicit list wins;
/// otherwise one bounded `git status` (tracked files only) supplies paths.
/// Neither the shell nor the network is involved.
pub fn active_paths(cwd: &Path) -> Vec<String> {
    if let Ok(value) = std::env::var("KODE_MEMORY_ACTIVE_PATHS") {
        let paths: Vec<String> = value
            .split(|c| c == '\n' || c == ',' || c == ':')
            .map(|part| part.trim().replace('\\', "/"))
            .filter(|part| !part.is_empty() && part.len() <= 512)
            .take(8)
            .collect();
        if !paths.is_empty() {
            return paths;
        }
    }
    if !cwd.is_absolute() || std::env::var("KODE_MEMORY_AUTO_RECALL_GIT").as_deref() == Ok("0") {
        return Vec::new();
    }
    let Ok(output) = std::process::Command::new("git")
        .args(["status", "--porcelain", "-z", "--untracked-files=no"])
        .current_dir(cwd)
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&output.stdout);
    text.split('\0')
        .filter_map(|entry| entry.get(3..).map(str::trim))
        .filter(|path| !path.is_empty() && path.len() <= 512)
        .take(8)
        .map(|path| path.replace('\\', "/"))
        .collect()
}

/// Prompt-time entry point shared by TUI hooks (and callable from other hosts).
pub fn auto_recall_for_prompt(
    root: &Path,
    cwd: &Path,
    query: &str,
    session_id: &str,
) -> Result<Option<String>> {
    if query.trim().is_empty() || session_id.is_empty() {
        return Ok(None);
    }
    let mut scopes = Vec::new();
    if let Some(scope) = crate::runtime_context::project_scope(root, cwd).ok().flatten() {
        scopes.push(scope);
    }
    scopes.push("shared".to_owned());
    let paths = active_paths(cwd);
    auto_recall_text(
        root,
        &scopes,
        &query.chars().take(256).collect::<String>(),
        paths.first().map(String::as_str),
        session_id,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Kind, Scope};

    #[test]
    fn silent_recall_is_deduplicated_and_thresholded() {
        let tmp = tempfile::tempdir().unwrap();
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        let scopes = vec!["project:desk".to_owned(), "shared".to_owned()];
        let id = store
            .write_for_test_full(
                "tester",
                None,
                Scope::Project("desk".into()),
                "UI 按钮必须禁用双击提交，避免重复派单。",
                vec!["ui".into()],
                Some(0.9),
                Kind::Invariant,
                None,
                vec![],
                vec![],
            )
            .unwrap();
        let hits = store
            .auto_recall(&scopes, "UI 按钮双击提交", None, "session-1", 3)
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, id);
        assert!(hits[0].score >= AUTO_RECALL_MIN_SCORE);
        // Same session never receives the same fact twice.
        assert!(store
            .auto_recall(&scopes, "UI 按钮双击提交", None, "session-1", 3)
            .unwrap()
            .is_empty());
        assert_eq!(
            store
                .auto_recall(&scopes, "UI 按钮双击提交", None, "session-2", 3)
                .unwrap()
                .len(),
            1
        );
        // No `search` event is emitted by the silent path.
        let log = std::fs::read_to_string(store.metrics.path()).unwrap();
        assert!(!log.contains("\"kind\":\"search\""));
        assert!(log.contains("\"kind\":\"recall\""));
    }
}
