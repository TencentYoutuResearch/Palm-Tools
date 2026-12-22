//! Prompt-time recall for PTY hooks. DSH applies the same confidence, path
//! and output limits to preloaded search results in memory-keywords.js.

use super::*;
use std::path::Path;

pub const AUTO_RECALL_MIN_SCORE: f32 = 0.42;
pub const AUTO_RECALL_MIN_CONFIDENCE: f32 = 0.75;
pub const AUTO_RECALL_MAX_ITEMS: usize = 3;
const AUTO_RECALL_BUDGET_BYTES: usize = 680;
const OPEN: &str = "<kode-memory-auto-recall>\n";
const CLOSE: &str = "</kode-memory-auto-recall>";

/// Only propagate IDs actually present in the final Kode startup prompt.
/// Unsupported backends and user-owned prompts have no injected snapshot.
/// An empty value also clears any stale IDs inherited from a parent CLI.
pub fn startup_snapshot_ids(args: &[String]) -> String {
    let snapshot = args.windows(2).find_map(|pair| {
        if pair[0] != "--append-system-prompt" {
            return None;
        }
        let (prompt, json) = pair[1].rsplit_once("\n<kode-memory-context>\n")?;
        if !prompt.trim_end().ends_with("</kode-memory>") {
            return None;
        }
        json.strip_suffix("\n</kode-memory-context>")
    });
    let Some(rows) = snapshot.and_then(|s| serde_json::from_str::<Vec<serde_json::Value>>(s).ok())
    else {
        return String::new();
    };
    rows.iter()
        .take(8)
        .filter_map(|row| row["id"].as_str())
        .filter(|id| valid_id(id))
        .collect::<Vec<_>>()
        .join(",")
}

fn valid_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

impl MemoryStore {
    /// Only return and count facts that fit the rendered block. Explicit MCP
    /// searches still have their own ranking, result limit and metrics.
    pub fn auto_recall(
        &mut self,
        scopes: &[String],
        query: &str,
        current_path: Option<&str>,
        session_id: &str,
        limit: usize,
    ) -> Result<Vec<SearchHit>> {
        Ok(self
            .auto_recall_lines(scopes, query, current_path, session_id, limit, "")?
            .into_iter()
            .map(|(hit, _)| hit)
            .collect())
    }

    fn auto_recall_lines(
        &mut self,
        scopes: &[String],
        query: &str,
        current_path: Option<&str>,
        session_id: &str,
        limit: usize,
        snapshot_ids: &str,
    ) -> Result<Vec<(SearchHit, String)>> {
        if !has_task(query) || session_id.trim().is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let limit = limit.min(AUTO_RECALL_MAX_ITEMS);
        let path = current_path.map(|s| s.replace('\\', "/"));
        let key = prompt_key(scopes, query, path.as_deref());
        // A fast read for repeated prompts. The transaction below arbitrates
        // concurrent calls. A miss or failed search must not suppress a retry.
        if self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM auto_recall_prompts WHERE session_id=?1 AND query_key=?2)",
            params![session_id, key],
            |row| row.get::<_, bool>(0),
        )? {
            return Ok(Vec::new());
        }
        let candidates = self.scoped_hits(scopes, query, path.as_deref(), limit * 3)?;
        let mut rows = Vec::new();
        let mut remaining = AUTO_RECALL_BUDGET_BYTES - OPEN.len() - CLOSE.len();
        {
            let mut seen = self.conn.prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM recall_seen WHERE session_id=?1 AND fact_id=?2)",
            )?;
            for hit in candidates {
                if rows.len() == limit {
                    break;
                }
                if !matches!(hit.kind.as_str(), "gotcha" | "invariant")
                    || hit.score < AUTO_RECALL_MIN_SCORE
                    || hit.confidence < AUTO_RECALL_MIN_CONFIDENCE
                    || !valid_id(&hit.id)
                    || snapshot_ids.split(',').take(8).any(|id| id == hit.id)
                    || seen.query_row(params![session_id, hit.id], |row| row.get::<_, bool>(0))?
                    || !self.auto_applicable(&hit.id, path.as_deref())?
                {
                    continue;
                }
                let snippet = hit.snippet.trim();
                if snippet.is_empty() {
                    continue;
                }
                let title = super::short_memory_title(hit.title.as_deref().unwrap_or_default());
                let text = if title.is_empty() || snippet.starts_with(&title) {
                    snippet.to_owned()
                } else {
                    format!("{title}: {snippet}")
                };
                let text = text
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .replace('<', "\\u003c");
                let line = format!("- [{}] {text}\n", hit.id);
                if line.len() <= remaining {
                    remaining -= line.len();
                    rows.push((hit, line));
                }
            }
        }
        let ids = rows.iter().map(|(h, _)| h.id.clone()).collect::<Vec<_>>();
        let claimed = self.record_recall_once(
            session_id,
            &ids,
            scopes.first().map(String::as_str),
            Some(&key),
        )?;
        rows.retain(|(hit, _)| claimed.contains(&hit.id));
        Ok(rows)
    }
}

// Keep explicit search available even for single characters. For automatic
// injection a generic acknowledgement can match arbitrary substrings (e.g.
// "ok" in "token") with a high lexical score.
fn has_task(query: &str) -> bool {
    let compact = query
        .chars()
        .filter(|c| c.is_alphanumeric())
        .take(24)
        .collect::<String>();
    const ACKS: &[&str] = &[
        "ok",
        "okay",
        "yes",
        "no",
        "thanks",
        "thankyou",
        "gotit",
        "sure",
        "continue",
        "proceed",
        "done",
        "好的",
        "好吧",
        "可以",
        "谢谢",
        "收到",
        "没问题",
        "了解",
        "确认",
        "同意",
        "都行",
        "明白",
        "继续",
        "继续吧",
        "请继续",
        "继续执行",
        "下一步",
    ];
    compact.chars().count() >= 2 && !ACKS.contains(&compact.to_ascii_lowercase().as_str())
}

fn prompt_key(scopes: &[String], query: &str, path: Option<&str>) -> String {
    let normalized = query
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    // Separate the UTF-8 fields without retaining prompt text or local paths.
    let hash = scopes
        .iter()
        .map(String::as_str)
        .chain([path.unwrap_or_default(), normalized.as_str()])
        .flat_map(|s| s.bytes().chain([0xff]))
        .fold(0xcbf29ce484222325_u64, |acc, byte| {
            (acc ^ u64::from(byte)).wrapping_mul(0x100000001b3)
        });
    format!("{hash:016x}")
}

/// One-shot helper for short-lived hook processes. An empty selection has no
/// token cost and does not advance deduplication state.
pub fn auto_recall_text(
    root: &Path,
    scopes: &[String],
    query: &str,
    current_path: Option<&str>,
    session_id: &str,
) -> Result<Option<String>> {
    crate::runtime_context::event("auto_recall", serde_json::json!({}));
    let mut store = MemoryStore::open_writer(root)?;
    let rows = store.auto_recall_lines(
        scopes,
        query,
        current_path,
        session_id,
        AUTO_RECALL_MAX_ITEMS,
        &std::env::var("KODE_MEMORY_SNAPSHOT_IDS").unwrap_or_default(),
    )?;
    if rows.is_empty() {
        return Ok(None);
    }
    let mut block = String::from(OPEN);
    for (_, line) in rows {
        block.push_str(&line);
    }
    block.push_str(CLOSE);
    Ok(Some(block))
}

fn relative_path<'a>(cwd: &str, path: &'a str) -> Option<&'a str> {
    let root = cwd.trim_end_matches('/');
    let windows = root.as_bytes().get(1) == Some(&b':');
    let path = if !cwd.is_empty()
        && path.get(..root.len()).is_some_and(|prefix| {
            if windows {
                prefix.eq_ignore_ascii_case(root)
            } else {
                prefix == root
            }
        })
        && path.as_bytes().get(root.len()) == Some(&b'/')
    {
        &path[root.len() + 1..]
    } else {
        path.strip_prefix("./").unwrap_or(path)
    };
    if path.contains(':') || path.split('/').any(|s| matches!(s, "" | "." | ".." | "~")) {
        return None;
    }
    Some(path)
}

/// Prefer a file named in the request over an unrelated dirty file. Keep
/// absolute paths only if they can be made relative to this workspace.
fn prompt_path(query: &str, cwd: &Path) -> Option<String> {
    let cwd = cwd.to_string_lossy().replace('\\', "/");
    query
        .split(|c: char| c.is_whitespace() || "'`\"()[]，。！？、,：;".contains(c))
        .find_map(|word| {
            let path = word.replace('\\', "/");
            if !path.contains('/') || path.contains("://") || path.len() > 512 {
                return None;
            }
            let mut path = path.as_str();
            while let Some((prefix, line)) = path.rsplit_once(':') {
                if line.is_empty() || !line.bytes().all(|b| b.is_ascii_digit()) {
                    break;
                }
                path = prefix;
            }
            let path = relative_path(&cwd, path)?;
            let extension = Path::new(path).extension()?.to_str()?;
            (!extension.is_empty() && extension.bytes().all(|c| c.is_ascii_alphanumeric()))
                .then(|| path.to_owned())
        })
}

/// Active-file hints for startup when the user has not submitted a task yet.
pub fn active_paths(cwd: &Path) -> Vec<String> {
    active_paths_for_prompt(cwd, "")
}

fn active_paths_for_prompt(cwd: &Path, query: &str) -> Vec<String> {
    if let Ok(value) = std::env::var("KODE_MEMORY_ACTIVE_PATHS") {
        let root = cwd.to_string_lossy().replace('\\', "/");
        let value = value.replace('\\', "/");
        let paths: Vec<String> = value
            .split(['\n', ',', ';'])
            .flat_map(|list| {
                let drive = list.trim().get(1..3) == Some(":/");
                list.split(move |c| c == ':' && !drive)
            })
            .filter_map(|part| relative_path(&root, part.trim()))
            .filter(|part| part.len() <= 512)
            .take(8)
            .map(str::to_owned)
            .collect();
        if !paths.is_empty() {
            return paths;
        }
    }
    if let Some(path) = prompt_path(query, cwd) {
        return vec![path];
    }
    if !cwd.is_absolute() || std::env::var("KODE_MEMORY_AUTO_RECALL_GIT").as_deref() == Ok("0") {
        return Vec::new();
    }
    tracked_paths(cwd)
}

fn tracked_paths(cwd: &Path) -> Vec<String> {
    // Porcelain always reports repository-relative paths, even with a
    // pathspec. Use the actual checkout (also a linked worktree's gitfile),
    // since the common directory can be in a different parent.
    let Some(prefix) = cwd
        .ancestors()
        .find(|dir| dir.join(".git").exists())
        .and_then(|root| cwd.strip_prefix(root).ok())
    else {
        return Vec::new();
    };
    let Ok(output) = crate::process::command("git")
        .args([
            "--no-optional-locks",
            "status",
            "--porcelain",
            "-z",
            "--untracked-files=no",
            "--",
            ".",
        ])
        .current_dir(cwd)
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    status_paths(&output.stdout, prefix)
}

fn status_paths(output: &[u8], prefix: &Path) -> Vec<String> {
    let mut records = output.split(|b| *b == 0);
    let mut paths = Vec::new();
    while let Some(record) = records.next() {
        if record.get(2) != Some(&b' ') {
            continue;
        }
        // With -z a rename/copy carries its old name in a second record.
        if record[..2].iter().any(|c| matches!(c, b'R' | b'C')) {
            records.next();
        }
        let Ok(name) = std::str::from_utf8(&record[3..]) else {
            continue;
        };
        let Ok(path) = Path::new(name).strip_prefix(prefix) else {
            continue;
        };
        let path = path.to_string_lossy().replace('\\', "/");
        if !path.is_empty() && path.len() <= 512 {
            paths.push(path);
            if paths.len() == 8 {
                break;
            }
        }
    }
    paths
}

/// Prompt-time entry point shared by TUI hooks (and callable from other hosts).
pub fn auto_recall_for_prompt(
    root: &Path,
    cwd: &Path,
    query: &str,
    session_id: &str,
) -> Result<Option<String>> {
    if !has_task(query) || session_id.trim().is_empty() {
        return Ok(None);
    }
    let mut scopes = Vec::new();
    if let Some(scope) = crate::runtime_context::project_scope(root, cwd)
        .ok()
        .flatten()
    {
        scopes.push(scope);
    }
    scopes.push("shared".to_owned());
    let paths = active_paths_for_prompt(cwd, query);
    auto_recall_text(
        root,
        &scopes,
        query,
        paths.first().map(String::as_str),
        session_id,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Kind, Scope};

    #[test]
    fn snapshot_skips_known_rows_without_counting_them_as_explicit_reads() {
        let tmp = tempfile::tempdir().unwrap();
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        let scopes = [String::from("shared")];
        let known = store
            .write_for_test("tester", None, Scope::Shared, "UI snapshot", vec![], None)
            .unwrap();
        let extra = store
            .write_for_test("tester", None, Scope::Shared, "UI new rule", vec![], None)
            .unwrap();
        let rows = store
            .auto_recall_lines(&scopes, "UI", None, "one", 3, &known)
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].0.id, extra);
        assert_eq!(store.record_recall("one", &[known], None, None).unwrap(), 1);
    }

    #[test]
    fn git_hints_are_scoped_to_the_workspace_and_drop_rename_sources() {
        let status = b" M outside.rs\0R  kode/apps/gui/new.rs\0kode/apps/gui/old.rs\0 C kode/copy.rs\0kode/old.rs\0 M kode2/no.rs\0";
        assert_eq!(
            status_paths(status, Path::new("kode")),
            ["apps/gui/new.rs", "copy.rs"]
        );
        let tmp = tempfile::tempdir().unwrap();
        let cwd = tmp.path().join("kode");
        std::fs::create_dir_all(cwd.join("apps/gui")).unwrap();
        std::fs::write(cwd.join("apps/gui/file.rs"), "fn main() {}").unwrap();
        std::fs::write(tmp.path().join("outside.rs"), "// sibling").unwrap();
        for args in [["init", "-q"], ["add", "."]] {
            assert!(crate::process::command("git")
                .current_dir(tmp.path())
                .args(args)
                .status()
                .unwrap()
                .success());
        }
        assert_eq!(tracked_paths(&cwd), ["apps/gui/file.rs"]);
    }

    #[test]
    fn acknowledgements_are_silent_and_paths_are_workspace_relative() {
        for ack in ["是", "行", "ok!", "继续", "好的。", "thanks", "🙂"] {
            assert!(!has_task(ack), "{ack}");
        }
        assert!(has_task("UI"));
        assert!(has_task("继续修复命中率"));
        let cwd = Path::new("/tmp/work");
        assert_eq!(
            prompt_path("see `/tmp/work/src/mod.rs:4:2`", cwd).as_deref(),
            Some("src/mod.rs")
        );
        assert_eq!(
            prompt_path(r"see src\widget.js", cwd).as_deref(),
            Some("src/widget.js")
        );
        assert_eq!(
            prompt_path(r"see C:\Work\src\widget.js", Path::new("c:/work")).as_deref(),
            Some("src/widget.js")
        );
        assert_eq!(
            prompt_path("https://example.com/a.rs ../src/b.rs /tmp/work2/c.rs", cwd),
            None
        );
    }

    #[test]
    fn a_miss_or_failed_write_does_not_consume_the_prompt() {
        let tmp = tempfile::tempdir().unwrap();
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        let scopes = [String::from("shared")];
        assert!(store
            .auto_recall(&scopes, "UI", None, "thread", 3)
            .unwrap()
            .is_empty());
        let id = store
            .write_for_test("tester", None, Scope::Shared, "UI rendering", vec![], None)
            .unwrap();
        store
            .conn
            .execute_batch(
                "CREATE TEMP TRIGGER fail_record BEFORE INSERT ON recall_seen BEGIN
             SELECT RAISE(ABORT, 'test failure'); END;",
            )
            .unwrap();
        assert!(store.auto_recall(&scopes, "UI", None, "thread", 3).is_err());
        store
            .conn
            .execute_batch("DROP TRIGGER fail_record;")
            .unwrap();
        assert_eq!(
            store.auto_recall(&scopes, "UI", None, "thread", 3).unwrap()[0].id,
            id
        );
    }

    #[test]
    fn explicit_paths_and_prior_mcp_reads_limit_automatic_injection() {
        let tmp = tempfile::tempdir().unwrap();
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        let scopes = [String::from("shared")];
        let mut ids = vec![];
        for path in ["src/a.rs", "src/b.rs"] {
            ids.push(
                store
                    .write_for_test_full(
                        "tester",
                        None,
                        Scope::Shared,
                        "UI rendering",
                        vec![],
                        Some(0.9),
                        Kind::Invariant,
                        None,
                        vec![path.into()],
                        vec![],
                    )
                    .unwrap(),
            );
        }
        assert!(store
            .auto_recall(&scopes, "UI", None, "one", 3)
            .unwrap()
            .is_empty());
        for (i, path) in ["src/a.rs", "src/b.rs"].iter().enumerate() {
            let hits = store
                .auto_recall(&scopes, "UI", Some(path), "one", 3)
                .unwrap();
            assert_eq!(hits.len(), 1);
            assert_eq!(hits[0].id, ids[i]);
        }
        store.record_recall("two", &ids, None, None).unwrap();
        assert!(store
            .auto_recall(&scopes, "UI", Some("src/a.rs"), "two", 3)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn only_rows_fitting_with_both_tags_are_counted() {
        let tmp = tempfile::tempdir().unwrap();
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        let scopes = [String::from("shared")];
        let mut ids = vec![];
        for i in 0..3 {
            let body = format!("UI {}{i}", "测".repeat(100));
            let id = store
                .write_for_test("tester", None, Scope::Shared, &body, vec![], None)
                .unwrap();
            let mut note = store.read(&id).unwrap();
            note.meta.title = Some("规".repeat(29));
            store.commit_to_facts(&note).unwrap();
            ids.push(id);
        }
        let text = auto_recall_text(tmp.path(), &scopes, "UI", None, "one")
            .unwrap()
            .unwrap();
        assert!(text.starts_with(OPEN) && text.ends_with(CLOSE));
        assert!(text.len() <= AUTO_RECALL_BUDGET_BYTES);
        assert_eq!(text.matches("- [").count(), 2);
        for id in ids {
            let n: i64 = store
                .conn
                .query_row(
                    "SELECT recall_count_30d FROM facts WHERE id=?1",
                    [&id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(n, i64::from(text.contains(&id)));
        }
        assert!(auto_recall_text(tmp.path(), &scopes, " ui ", None, "one")
            .unwrap()
            .is_none());
    }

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
