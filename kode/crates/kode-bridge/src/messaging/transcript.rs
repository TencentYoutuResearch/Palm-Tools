//! Bounded recent-history previews; original CLI logs remain authoritative.
use anyhow::Result;
use serde_json::{json,Value};
use std::{io::{Read,Seek,SeekFrom},path::Path};

fn timestamp(value:&Value)->Option<i64>{
    value.as_i64().or_else(||value.as_str().and_then(|text|chrono::DateTime::parse_from_rfc3339(text).ok()).map(|time|time.timestamp_millis())).filter(|time|*time>=0)
}
fn bounded(value:&Value,limit:usize)->String{crate::semantic::value_to_preview(value,limit)}
fn records(line:&str)->Vec<Value>{
    let Ok(value)=serde_json::from_str::<Value>(line) else{return vec![]};
    let time=timestamp(&value["timestamp"]).or_else(||timestamp(&value["time"]));
    let mut rows=Vec::new();
    let payload=if value["type"]=="response_item"{&value["payload"]}else{&value};
    match payload["type"].as_str().unwrap_or(""){
        "function_call"|"custom_tool_call"=>{
            let arguments=payload.get("arguments").or_else(||payload.get("input")).cloned().unwrap_or(json!({}));
            let arguments=if let Some(text)=arguments.as_str(){serde_json::from_str::<Value>(text).unwrap_or(json!({"input":text}))}else{arguments};
            rows.push(json!({"kind":"tool_call","call_id":payload.get("call_id").or_else(||payload.get("callId")),"name":payload["name"],"arguments":arguments}));
        },
        "function_call_output"|"custom_tool_call_output"|"function_call_result"=>rows.push(json!({"kind":"tool_result","call_id":payload.get("call_id").or_else(||payload.get("callId")),"text":bounded(&payload["output"],4096),"is_error":matches!(payload["status"].as_str(),Some("failed"|"error"|"errored"))})),
        _=>{
            rows.extend(crate::parse_transcript_lines([line]).into_iter().filter(|row|row["kind"]=="text"));
            if let Some(content)=value.pointer("/message/content").and_then(Value::as_array){for block in content{
                match block["type"].as_str(){
                    Some("tool_use") if block.get("id").and_then(Value::as_str).is_some()=>rows.push(json!({"kind":"tool_call","call_id":block["id"],"name":block["name"],"arguments":block["input"]})),
                    Some("tool_result")=>rows.push(json!({"kind":"tool_result","call_id":block["tool_use_id"],"text":bounded(&block["content"],4096),"is_error":block["is_error"].as_bool().unwrap_or(false)})),
                    _=>{}
                }
            }}
        }
    }
    if value["type"]=="event_msg"{
        let event=&value["payload"];
        match event["type"].as_str(){
            Some("task_started"|"turn_started")=>rows.push(json!({"kind":"turn_start","native_turn_id":event["turn_id"]})),
            Some("task_complete"|"task_completed"|"turn_complete")=>rows.push(json!({"kind":"turn_end","reason":"completed"})),
            Some("turn_aborted"|"task_aborted")=>rows.push(json!({"kind":"turn_end","reason":"aborted"})),
            _=>{}
        }
    }
    for row in &mut rows {if let Some(time)=time{row["time"]=json!(time);}}
    rows
}

pub(super) fn recent(path:&Path,limit:usize,tail_bytes:usize)->Result<Value> {
    recent_before(path,limit,tail_bytes,None)
}
pub(super) fn recent_before(path:&Path,limit:usize,tail_bytes:usize,before:Option<i64>)->Result<Value> {
    let mut file=std::fs::File::open(path)?;
    let size=file.metadata()?.len();
    let start=size.saturating_sub(tail_bytes as u64);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes=Vec::with_capacity(size.saturating_sub(start) as usize);
    file.read_to_end(&mut bytes)?;
    from_tail(&bytes,start>0,limit,before)
}
/// Same window over a zstd-compressed log (Codex archives older rollouts),
/// decoded as a stream so only the last `tail_bytes` stay in memory.
pub(super) fn recent_compressed_before(path:&Path,limit:usize,tail_bytes:usize,before:Option<i64>)->Result<Value> {
    let mut decoder=ruzstd::decoding::StreamingDecoder::new(std::io::BufReader::new(std::fs::File::open(path)?)).map_err(|error|anyhow::anyhow!("{error}"))?;
    let (mut bytes,mut chunk,mut cut)=(Vec::new(),vec![0u8;256*1024],false);
    loop {
        let read=decoder.read(&mut chunk)?;
        if read==0 {break}
        bytes.extend_from_slice(&chunk[..read]);
        if bytes.len()>2*tail_bytes {bytes.drain(..bytes.len()-tail_bytes);cut=true;}
    }
    if bytes.len()>tail_bytes {bytes.drain(..bytes.len()-tail_bytes);cut=true;}
    from_tail(&bytes,cut,limit,before)
}
/// Fast availability probe matching `recent_before(path, 1, tail_bytes, None)["available"]`:
/// files larger than `tail_bytes` are truncated (`cut == true`) and therefore always available
/// without reading or parsing bytes; smaller files inspect only their content.
pub(super) fn available_uncompressed(path: &Path, tail_bytes: usize) -> Result<bool> {
    if std::fs::metadata(path)?.len() > tail_bytes as u64 {
        return Ok(true);
    }
    Ok(recent_before(path, 1, tail_bytes, None)?["available"] != false)
}
/// Fast availability probe for zstd-compressed Codex rollouts matching
/// `recent_compressed_before(path, 1, tail_bytes, None)["available"]`:
/// stops streaming as soon as decoded bytes exceed `tail_bytes` (`cut == true`)
/// instead of decompressing multi-megabyte archived rollouts to EOF.
pub(super) fn available_compressed(path: &Path, tail_bytes: usize) -> Result<bool> {
    let mut decoder = ruzstd::decoding::StreamingDecoder::new(std::io::BufReader::new(std::fs::File::open(path)?))
        .map_err(|error| anyhow::anyhow!("{error}"))?;
    let mut bytes = Vec::with_capacity(tail_bytes.min(64 * 1024));
    let mut chunk = [0u8; 8192];
    loop {
        let read = decoder.read(&mut chunk)?;
        if read == 0 {
            break;
        }
        bytes.extend_from_slice(&chunk[..read]);
        if bytes.len() > tail_bytes {
            return Ok(true);
        }
    }
    Ok(from_tail(&bytes, false, 1, None)?["available"] != false)
}

/// Pre-indexed single-pass filesystem snapshot for a single `workbench_transcripts_check` batch.
/// Avoids repeating O(N) directory walks (`~/.cursor/chats`, `~/.cursor/projects`, `~/.codex/sessions`,
/// `~/.{claude,tclaude,codebuddy}/projects`) and O(N) SQLite opens (`state_5.sqlite`) per saved tab.
struct BatchIndex {
    cursor_by_id: Option<std::collections::HashMap<String, std::path::PathBuf>>,
    project_jsonl: std::collections::HashMap<u8, std::collections::HashMap<String, std::path::PathBuf>>,
    codex: std::collections::HashMap<u8, CodexBatchIndex>,
}

struct CodexBatchIndex {
    recorded: std::collections::HashMap<String, std::path::PathBuf>,
    plain_by_id: std::collections::HashMap<String, std::path::PathBuf>,
    zipped_by_id: std::collections::HashMap<String, std::path::PathBuf>,
    all_plain: Vec<std::path::PathBuf>,
    all_zipped: Vec<std::path::PathBuf>,
    has_legacy_plain: bool,
}

impl CodexBatchIndex {
    fn build(home: &Path) -> Self {
        let mut recorded = std::collections::HashMap::new();
        let db_path = home.join("state_5.sqlite");
        if let Ok(conn) = rusqlite::Connection::open_with_flags(
            &db_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        ) {
            if let Ok(mut stmt) = conn.prepare("SELECT id, rollout_path FROM threads") {
                if let Ok(rows) = stmt.query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                }) {
                    for row in rows.flatten() {
                        recorded.insert(row.0, std::path::PathBuf::from(row.1));
                    }
                }
            }
        }
        let mut index = Self {
            recorded,
            plain_by_id: std::collections::HashMap::new(),
            zipped_by_id: std::collections::HashMap::new(),
            all_plain: Vec::new(),
            all_zipped: Vec::new(),
            has_legacy_plain: false,
        };
        index.walk(&home.join("sessions"));
        index
    }

    fn walk(&mut self, dir: &Path) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if kind.is_dir() {
                self.walk(&path);
            } else if kind.is_file() {
                let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                    continue;
                };
                let (zipped, stem) = if let Some(s) = name.strip_suffix(".jsonl.zst") {
                    (true, s)
                } else if let Some(s) = name.strip_suffix(".jsonl") {
                    (false, s)
                } else {
                    continue;
                };
                let uuid_tail = stem
                    .get(stem.len().saturating_sub(36)..)
                    .filter(|s| s.len() == 36 && uuid::Uuid::parse_str(s).is_ok());
                if zipped {
                    if let Some(id) = uuid_tail {
                        self.zipped_by_id.entry(id.to_owned()).or_insert_with(|| path.clone());
                    }
                    self.all_zipped.push(path);
                } else {
                    if let Some(id) = uuid_tail {
                        self.plain_by_id.entry(id.to_owned()).or_insert_with(|| path.clone());
                    } else {
                        self.has_legacy_plain = true;
                    }
                    self.all_plain.push(path);
                }
            }
        }
    }

    fn resolve(&self, session_id: &str) -> (Option<std::path::PathBuf>, Option<std::path::PathBuf>, bool) {
        if let Some(recorded) = self.recorded.get(session_id) {
            let zipped = recorded.extension().is_some_and(|e| e == "zst");
            if !zipped && recorded.is_file() {
                return (Some(recorded.clone()), None, false);
            }
            let mut archive = recorded.as_os_str().to_os_string();
            if !zipped {
                archive.push(".zst");
            }
            let archive = std::path::PathBuf::from(archive);
            if archive.is_file() {
                return (None, Some(archive), false);
            }
        }
        if let Some(p) = self.plain_by_id.get(session_id) {
            if p.is_file() {
                return (Some(p.clone()), None, false);
            }
        }
        if let Some(p) = self.zipped_by_id.get(session_id) {
            if p.is_file() {
                return (None, Some(p.clone()), false);
            }
        }
        if session_id.len() != 36 || uuid::Uuid::parse_str(session_id).is_err() {
            let plain_suffix = format!("{session_id}.jsonl");
            if let Some(p) = self.all_plain.iter().find(|p| {
                p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.ends_with(&plain_suffix))
            }) {
                return (Some(p.clone()), None, false);
            }
            let zst_suffix = format!("{session_id}.jsonl.zst");
            if let Some(p) = self.all_zipped.iter().find(|p| {
                p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.ends_with(&zst_suffix))
            }) {
                return (None, Some(p.clone()), false);
            }
        }
        (None, None, self.has_legacy_plain)
    }
}

fn scan_cursor_transcripts(home: &Path) -> std::collections::HashMap<String, std::path::PathBuf> {
    let mut map = std::collections::HashMap::new();
    let projects = home.join(".cursor").join("projects");
    let Ok(entries) = std::fs::read_dir(projects) else {
        return map;
    };
    for proj in entries.flatten() {
        let transcripts_dir = proj.path().join("agent-transcripts");
        let Ok(sessions) = std::fs::read_dir(transcripts_dir) else {
            continue;
        };
        for session_dir in sessions.flatten() {
            let Some(id) = session_dir.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let candidate = session_dir.path().join(format!("{id}.jsonl"));
            if candidate.is_file() {
                map.entry(id).or_insert(candidate);
            }
        }
    }
    map
}

fn scan_project_jsonl(projects_root: &Path) -> std::collections::HashMap<String, std::path::PathBuf> {
    let mut map = std::collections::HashMap::new();
    let Ok(entries) = std::fs::read_dir(projects_root) else {
        return map;
    };
    for slug in entries.flatten() {
        let slug_path = slug.path();
        if !slug_path.is_dir() {
            continue;
        }
        let Ok(files) = std::fs::read_dir(&slug_path) else {
            continue;
        };
        for file in files.flatten() {
            let Some(name) = file.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let Some(stem) = name.strip_suffix(".jsonl") else {
                continue;
            };
            map.entry(stem.to_owned()).or_insert_with(|| file.path());
        }
    }
    map
}

impl BatchIndex {
    fn new(entries: &[Option<(kode_core::session::jsonl_tail::Backend, String, String)>]) -> Self {
        use kode_core::session::jsonl_tail::Backend;
        let home = dirs::home_dir();
        let mut need_cursor = false;
        let mut need_codex = false;
        let mut need_tcodex = false;
        let mut need_claude = false;
        let mut need_tclaude = false;
        let mut need_codebuddy = false;
        for entry in entries.iter().flatten() {
            match entry.0 {
                Backend::Cursor => need_cursor = true,
                Backend::Codex => need_codex = true,
                Backend::Tcodex => need_tcodex = true,
                Backend::Claude => need_claude = true,
                Backend::Tclaude => need_tclaude = true,
                Backend::Codebuddy => need_codebuddy = true,
                Backend::Opencode | Backend::Kimi => {}
            }
        }
        let cursor_by_id = if need_cursor {
            home.as_deref().map(scan_cursor_transcripts)
        } else {
            None
        };
        let mut project_jsonl = std::collections::HashMap::new();
        if let Some(home) = home.as_deref() {
            if need_claude {
                project_jsonl.insert(1, scan_project_jsonl(&home.join(".claude").join("projects")));
            }
            if need_tclaude {
                project_jsonl.insert(2, scan_project_jsonl(&home.join(".tclaude").join("projects")));
            }
            if need_codebuddy {
                project_jsonl.insert(3, scan_project_jsonl(&home.join(".codebuddy").join("projects")));
            }
        }
        let mut codex = std::collections::HashMap::new();
        if need_codex {
            if let Some(chome) = kode_core::session::jsonl_tail::codex_home(Backend::Codex) {
                codex.insert(1, CodexBatchIndex::build(&chome));
            }
        }
        if need_tcodex {
            if let Some(chome) = kode_core::session::jsonl_tail::codex_home(Backend::Tcodex) {
                codex.insert(2, CodexBatchIndex::build(&chome));
            }
        }
        Self {
            cursor_by_id,
            project_jsonl,
            codex,
        }
    }

    fn probe(
        &self,
        backend: kode_core::session::jsonl_tail::Backend,
        cwd: &str,
        session_id: &str,
        tail_bytes: usize,
    ) -> bool {
        use kode_core::session::jsonl_tail::Backend;
        match backend {
            Backend::Cursor => {
                let Some(path) = self.cursor_by_id.as_ref().and_then(|m| m.get(session_id)) else {
                    return false;
                };
                available_uncompressed(path, tail_bytes).unwrap_or(true)
            }
            Backend::Codex | Backend::Tcodex => {
                let key = if backend == Backend::Codex { 1 } else { 2 };
                if let Some(idx) = self.codex.get(&key) {
                    let (plain, zipped, fallback) = idx.resolve(session_id);
                    if let Some(path) = plain {
                        return available_uncompressed(&path, tail_bytes).unwrap_or(true);
                    }
                    if let Some(path) = zipped {
                        return available_compressed(&path, tail_bytes).unwrap_or(true);
                    }
                    if !fallback {
                        return false;
                    }
                }
                if let Some(path) = kode_core::session::jsonl_tail::resolve_transcript_path(
                    backend,
                    Path::new(cwd),
                    session_id,
                ) {
                    return available_uncompressed(&path, tail_bytes).unwrap_or(true);
                }
                if let Some(path) =
                    kode_core::session::jsonl_tail::find_compressed_codex_session(backend, session_id)
                {
                    return available_compressed(&path, tail_bytes).unwrap_or(true);
                }
                false
            }
            Backend::Claude | Backend::Tclaude | Backend::Codebuddy => {
                if let Some(direct) = backend.session_path(Path::new(cwd), session_id) {
                    if direct.is_file() {
                        return available_uncompressed(&direct, tail_bytes).unwrap_or(true);
                    }
                }
                let key = match backend {
                    Backend::Claude => 1,
                    Backend::Tclaude => 2,
                    Backend::Codebuddy => 3,
                    _ => unreachable!(),
                };
                let Some(path) = self.project_jsonl.get(&key).and_then(|m| m.get(session_id)) else {
                    return false;
                };
                available_uncompressed(path, tail_bytes).unwrap_or(true)
            }
            Backend::Opencode | Backend::Kimi => {
                let Some(path) = kode_core::session::jsonl_tail::resolve_transcript_path(
                    backend,
                    Path::new(cwd),
                    session_id,
                ) else {
                    return false;
                };
                available_uncompressed(&path, tail_bytes).unwrap_or(true)
            }
        }
    }
}

/// Evaluate transcript availability for a batch of resolved tabs using a single-pass filesystem index.
pub(super) fn check_batch(
    resolved: &[Option<(kode_core::session::jsonl_tail::Backend, String, String)>],
    tail_bytes: usize,
) -> Vec<bool> {
    let index = BatchIndex::new(resolved);
    resolved
        .iter()
        .map(|entry| {
            let Some((backend, cwd, session_id)) = entry.as_ref() else {
                return true;
            };
            index.probe(*backend, cwd, session_id, tail_bytes)
        })
        .collect()
}
fn from_tail(bytes:&[u8],cut:bool,limit:usize,before:Option<i64>)->Result<Value> {
    // A tail may begin in UTF-8 or JSON; discard just that incomplete record.
    let begin=if !cut {0}else{bytes.iter().position(|byte|*byte==b'\n').map(|position|position+1).unwrap_or(bytes.len())};
    let source=String::from_utf8_lossy(&bytes[begin..]);
    let mut timeline=source.lines().flat_map(records).collect::<Vec<_>>();
    if let Some(before)=before{timeline.retain(|row|row["time"].as_i64().is_some_and(|time|time<before));}
    let texts=timeline.iter().enumerate().filter(|(_,row)|row["kind"]=="text").map(|(index,_)|index).collect::<Vec<_>>();
    let omitted=texts.len().saturating_sub(limit);
    let first=texts.get(omitted).copied().unwrap_or(0);
    // Keep a real native start marker immediately preceding the selected window.
    let first=timeline[..first].iter().rposition(|row|row["kind"]=="turn_start").filter(|index|!timeline[*index..first].iter().any(|row|row["kind"]=="text")).unwrap_or(first);
    if first>0 {timeline.drain(..first);}
    let messages=timeline.iter().filter(|row|row["kind"]=="text").cloned().collect::<Vec<_>>();
    let count=messages.len();
    let available=cut||before.is_some()||!timeline.is_empty();
    Ok(json!({"messages":messages,"timeline":timeline,"available":available,"history_window":{"count":count,"truncated":cut||omitted>0}}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    #[test]
    fn large_native_logs_load_only_recent_complete_messages() {
        let root=tempfile::tempdir().unwrap();let path=root.path().join("history.jsonl");
        let mut file=std::fs::File::create(&path).unwrap();file.set_len(80*1024*1024).unwrap();file.seek(SeekFrom::End(0)).unwrap();writeln!(file).unwrap();
        for text in ["older","recent request","recent answer"] {
            writeln!(file,"{}",json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":text}]}})).unwrap();
        }
        let result=recent(&path,2,4096).unwrap();
        assert_eq!(result["history_window"],json!({"count":2,"truncated":true}));
        assert_eq!(result["messages"][0]["text"],"recent request");assert_eq!(result["messages"][1]["text"],"recent answer");
    }
    #[test]
    fn compressed_codex_rollouts_read_like_plain_ones(){
        let root=tempfile::tempdir().unwrap();let path=root.path().join("rollout.jsonl.zst");
        let plain=["older","recent request","recent answer"].map(|text|json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":text}]}}).to_string()).join("\n");
        std::fs::write(&path,ruzstd::encoding::compress_to_vec(plain.as_bytes(),ruzstd::encoding::CompressionLevel::Fastest)).unwrap();
        let result=recent_compressed_before(&path,80,8*1024*1024,None).unwrap();
        assert_eq!(result["history_window"],json!({"count":3,"truncated":false}));
        let result=recent_compressed_before(&path,80,4096.min(plain.len()-10),None).unwrap();
        assert_eq!(result["history_window"]["truncated"],true);assert_eq!(result["messages"][1]["text"],"recent answer");
    }
    #[test]
    fn native_timestamps_tools_and_completion_are_retained(){
        let root=tempfile::tempdir().unwrap();let path=root.path().join("history.jsonl");
        let rows=[json!({"timestamp":"2026-01-01T00:00:00Z","type":"event_msg","payload":{"type":"task_started","turn_id":"turn-1"}}),json!({"timestamp":"2026-01-01T00:00:01Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Check cwd"}]}}),json!({"timestamp":"2026-01-01T00:00:03Z","type":"response_item","payload":{"type":"function_call","name":"exec_command","call_id":"call-1","arguments":"{\"cmd\":\"pwd\"}"}}),json!({"timestamp":"2026-01-01T00:00:05Z","type":"response_item","payload":{"type":"function_call_output","call_id":"call-1","output":"/srv/project"}}),json!({"timestamp":"2026-01-01T00:00:20Z","type":"event_msg","payload":{"type":"task_complete"}})];
        std::fs::write(&path,rows.iter().map(Value::to_string).collect::<Vec<_>>().join("\n")).unwrap();
        let result=recent(&path,80,4096).unwrap();let timeline=result["timeline"].as_array().unwrap();
        assert_eq!(timeline.iter().map(|row|row["kind"].as_str().unwrap()).collect::<Vec<_>>(),vec!["turn_start","text","tool_call","tool_result","turn_end"]);
        assert_eq!(timeline[2]["arguments"]["cmd"],"pwd");assert_eq!(timeline[4]["time"].as_i64().unwrap()-timeline[0]["time"].as_i64().unwrap(),20000);
    }
    #[test]
    fn cursor_jsonl_transcripts_unwrap_user_query_and_ignore_unlinked_tool_calls() {
        let root=tempfile::tempdir().unwrap();let path=root.path().join("cursor.jsonl");
        let rows=[
            json!({"role":"user","message":{"content":[{"type":"text","text":"<timestamp>Wed</timestamp>\n<user_query>\n检查一下 dsh 切换\n</user_query>"}]}}),
            json!({"role":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{"path":"/tmp/a.rs"}}]}}),
            json!({"role":"assistant","message":{"content":[{"type":"text","text":"已经定位到根因。"},{"type":"tool_use","name":"Grep","input":{"pattern":"cursor"}}]}}),
        ];
        std::fs::write(&path,rows.iter().map(Value::to_string).collect::<Vec<_>>().join("\n")).unwrap();
        let result=recent(&path,80,4096).unwrap();
        assert_eq!(result["available"],true);
        assert_eq!(result["history_window"],json!({"count":2,"truncated":false}));
        assert_eq!(result["messages"][0],json!({"role":"user","text":"检查一下 dsh 切换","kind":"text"}));
        assert_eq!(result["messages"][1],json!({"role":"agent","text":"已经定位到根因。","kind":"text"}));
        assert_eq!(result["timeline"].as_array().unwrap().len(),2);
    }
    #[test]
    fn non_conversational_files_report_unavailable() {
        let root=tempfile::tempdir().unwrap();let path=root.path().join("meta.json");
        std::fs::write(&path,r#"{"cwd":"/tmp/project","title":"Cursor Chat"}"#).unwrap();
        let result=recent(&path,80,4096).unwrap();
        assert_eq!(result["available"],false);
        assert_eq!(result["history_window"],json!({"count":0,"truncated":false}));
        assert!(result["messages"].as_array().unwrap().is_empty());
        assert_eq!(available_uncompressed(&path, 4096).unwrap(), false);
    }
    #[test]
    fn fast_availability_matches_recent_for_plain_and_compressed_files() {
        let root = tempfile::tempdir().unwrap();
        let empty = root.path().join("empty.jsonl");
        std::fs::write(&empty, b"").unwrap();
        assert_eq!(available_uncompressed(&empty, 4096).unwrap(), false);

        let small_msg = root.path().join("small.jsonl");
        let line = json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"hello"}]}}).to_string();
        std::fs::write(&small_msg, &line).unwrap();
        assert_eq!(available_uncompressed(&small_msg, 4096).unwrap(), true);

        let large_plain = root.path().join("large.jsonl");
        std::fs::write(&large_plain, vec![b' '; 8192]).unwrap();
        assert_eq!(available_uncompressed(&large_plain, 4096).unwrap(), true);

        let small_zst_empty = root.path().join("empty.jsonl.zst");
        std::fs::write(&small_zst_empty, ruzstd::encoding::compress_to_vec(br#"{"type":"session_meta"}"#.as_slice(), ruzstd::encoding::CompressionLevel::Fastest)).unwrap();
        assert_eq!(available_compressed(&small_zst_empty, 4096).unwrap(), false);

        let small_zst_msg = root.path().join("msg.jsonl.zst");
        std::fs::write(&small_zst_msg, ruzstd::encoding::compress_to_vec(line.as_bytes(), ruzstd::encoding::CompressionLevel::Fastest)).unwrap();
        assert_eq!(available_compressed(&small_zst_msg, 4096).unwrap(), true);

        let large_zst = root.path().join("large.jsonl.zst");
        let repeated = format!("{line}\n").repeat(200);
        assert!(repeated.len() > 4096);
        std::fs::write(&large_zst, ruzstd::encoding::compress_to_vec(repeated.as_bytes(), ruzstd::encoding::CompressionLevel::Fastest)).unwrap();
        assert_eq!(available_compressed(&large_zst, 4096).unwrap(), true);
    }
    #[test]
    fn single_pass_batch_scanners_index_cursor_project_and_codex_layouts() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        // Cursor layout
        let cursor_file = home.join(".cursor/projects/slug-a/agent-transcripts/cur-1/cur-1.jsonl");
        std::fs::create_dir_all(cursor_file.parent().unwrap()).unwrap();
        std::fs::write(&cursor_file, b"{}\n").unwrap();
        let cursor_map = scan_cursor_transcripts(home);
        assert_eq!(cursor_map.get("cur-1"), Some(&cursor_file));
        assert!(cursor_map.get("cur-missing").is_none());

        // Project jsonl layout (Claude/Tclaude/Codebuddy)
        let claude_file = home.join(".claude/projects/proj-x/sid-1.jsonl");
        std::fs::create_dir_all(claude_file.parent().unwrap()).unwrap();
        std::fs::write(&claude_file, b"{}\n").unwrap();
        let claude_map = scan_project_jsonl(&home.join(".claude/projects"));
        assert_eq!(claude_map.get("sid-1"), Some(&claude_file));
        assert!(claude_map.get("sid-missing").is_none());

        // Codex layout (plain + compressed .jsonl.zst)
        let codex_home = home.join(".codex");
        let plain_id = "019d0000-0000-7000-8000-000000000001";
        let zst_id = "019d0000-0000-7000-8000-000000000002";
        let day = codex_home.join("sessions/2026/12/22");
        std::fs::create_dir_all(&day).unwrap();
        let plain = day.join(format!("rollout-2026-12-22-{plain_id}.jsonl"));
        let zipped = day.join(format!("rollout-2026-12-22-{zst_id}.jsonl.zst"));
        std::fs::write(&plain, b"{}\n").unwrap();
        std::fs::write(&zipped, b"").unwrap();
        let codex_idx = CodexBatchIndex::build(&codex_home);
        assert_eq!(codex_idx.resolve(plain_id), (Some(plain), None, false));
        assert_eq!(codex_idx.resolve(zst_id), (None, Some(zipped), false));
        assert_eq!(codex_idx.resolve("019d0000-0000-7000-8000-999999999999"), (None, None, false));
    }
}
