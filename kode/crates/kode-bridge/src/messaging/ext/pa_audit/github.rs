use super::{hash, json, Error, Result, StatusCode, Value};
use regex::Regex;
use std::{
    io::{Read, Seek},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

fn unavailable(_: impl std::fmt::Display) -> Error {
    Error(
        StatusCode::SERVICE_UNAVAILABLE,
        "Cannot verify GitHub PR metadata".into(),
    )
}

// A file avoids pipe backpressure while polling the deadline on synchronous board updates.
fn output(program: &str, args: &[&str], cwd: Option<&str>) -> Result<String> {
    let mut file = tempfile::tempfile().map_err(unavailable)?;
    let mut cmd = Command::new(program);
    if let Some(path) = cwd {
        cmd.current_dir(path);
    }
    let mut child = cmd
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(file.try_clone().map_err(unavailable)?)
        .spawn()
        .map_err(unavailable)?;
    let deadline = Instant::now() + Duration::from_secs(if program == "gh" { 15 } else { 5 });
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            // subsecond-timer: bounded startup/shutdown retry - poll Git or gh exit until the 5s or 15s deadline.
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(unavailable(program));
            }
        }
    }
    file.rewind().map_err(unavailable)?;
    let mut text = String::new();
    file.read_to_string(&mut text).map_err(unavailable)?;
    Ok(text.trim().to_owned())
}

fn oid(s: &str) -> bool {
    s.len() == 40
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(super) fn check(task: &str, url: &str, cwd: &str) -> Result<Value> {
    let Some(parts) =
        Regex::new(r"^https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/([1-9][0-9]*)$")
            .unwrap()
            .captures(url)
    else {
        return Ok(json!({"missing":["GitHub PR URL"]}));
    };
    let repo = parts[1].to_ascii_lowercase();
    let git = |args: &[&str]| output("git", args, Some(cwd));
    if !git(&["remote", "-v"])?
        .lines()
        .filter_map(|l| l.split_whitespace().nth(1))
        .any(|s| {
            let remote = s.trim_end_matches(".git").to_ascii_lowercase();
            remote == format!("https://github.com/{repo}")
                || remote == format!("git@github.com:{repo}")
        })
    {
        return Ok(json!({"missing":["PR from this workspace repository"]}));
    }
    let pr: Value = serde_json::from_str(&output(
        "gh",
        &[
            "pr",
            "view",
            url,
            "--json",
            "number,body,title,files,state,isDraft,headRefOid,baseRefOid,mergeCommit",
        ],
        None,
    )?)
    .map_err(unavailable)?;
    let head = git(&["rev-parse", "HEAD"])?;
    let merge = pr["mergeCommit"]["oid"].as_str().unwrap_or_default();
    if pr["number"].as_u64().map(|n| n.to_string()).as_deref() != Some(&parts[2])
        || !(pr["headRefOid"] == head
            || pr["state"] == "MERGED"
                && oid(merge)
                && git(&["merge-base", "--is-ancestor", merge, &head]).is_ok())
    {
        return Ok(json!({"missing":["published workspace HEAD on the referenced PR"]}));
    }
    Ok(review(task, url, &pr))
}

fn review(task: &str, url: &str, pr: &Value) -> Value {
    let mut missing = Vec::new();
    let files = pr["files"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    if files.is_empty() || !oid(pr["headRefOid"].as_str().unwrap_or_default()) {
        missing.push("published changes");
    }
    if !(pr["state"] == "OPEN" && pr["isDraft"] == false
        || pr["state"] == "MERGED" && oid(pr["mergeCommit"]["oid"].as_str().unwrap_or_default()))
    {
        missing.push("ready or merged PR");
    }
    let re = |pattern: &str| Regex::new(pattern).unwrap();
    let body = pr["body"].as_str().unwrap_or_default();
    let heading = re(
        r"(?im)^[ \t]{0,3}#{0,6}[ \t]*[*_]{0,2}[ \t]*(?:local[ \t]+validation|validation|verification|本地验证|验证(?:结果)?)[*_ :\t]*(?:[（(].*[)）])?\r?$",
    );
    let Some(start) = heading.find(body) else {
        return json!({"missing":["Local validation block"]});
    };
    let section = re(r"(?m)^#{1,6}[ \t]+\S")
        .split(&body[start.end()..])
        .next()
        .unwrap_or_default();
    let base = pr["baseRefOid"].as_str().unwrap_or_default();
    if !re(r#"(?i)\b(?:base[_ ]sha|base(?: commit)?|基准(?:提交)?)\s*[:=]\s*[`'"（(]?\s*([0-9a-f]{7,40})\b"#)
        .captures(section).is_some_and(|m|oid(base)&&base.starts_with(&m[1])){
        missing.push("current base_sha");
    }
    for (label, pattern) in [
        ("passed", "pass(?:ed)?|success(?:ful)?"),
        ("failed", "fail(?:ed)?|failures?|errors?"),
        ("skipped", "skip(?:ped)?|ignored?"),
    ] {
        let count = [
            format!(r"(?i)\b(?:{pattern})\b[ \t]*[:=][ \t]*\*{{0,2}}([0-9]+)"),
            format!(r"(?i)\b([0-9]+)[ \t]*(?:pre-existing[ \t]+)?(?:{pattern})\b"),
            format!(r"(?i)\b(?:{pattern})\b[ \t]+([0-9]+)"),
        ]
        .iter()
        .find_map(|p| re(p).captures(section)?[1].parse::<u64>().ok());
        match (label, count) {
            (_, None) => missing.push(label),
            ("passed", Some(0)) | ("failed", Some(1..)) => missing.push("passing validation"),
            _ => {}
        }
    }
    let command = re(
        r"(?:^|[ \t])(?:npm|pnpm|npx|node|cargo|rustup|bash|sh|git|python3?|ruby|actionlint|gh|make)(?:\s|$)|^\./",
    );
    let label = re(r"(?i)^[-*]?\s*commands?\s*[:=]\s*");
    let mut fenced = false;
    let mut commands = Vec::new();
    for line in section.lines().map(str::trim) {
        if line.starts_with("```") {
            fenced = !fenced;
            continue;
        }
        if fenced || label.is_match(line) {
            commands.push(label.replace(line, "").into_owned());
        }
        commands.extend(line.split('`').skip(1).step_by(2).map(str::to_owned));
    }
    commands.retain(|s| command.is_match(s));
    if commands.is_empty() {
        missing.push("commands");
    }
    let paths: Vec<_> = files.iter().filter_map(|f| f["path"].as_str()).collect();
    let rust = re(
        r"^kode/(crates/|vendor/|apps/gui/src-tauri/|Cargo\.(toml|lock)$|rust-toolchain\.toml$)|\.rs$",
    );
    let verify = re(r"(?:^|[\s/])verify\.mjs\b|(?:^|\s)--workspace\b|\bdesktop-engine\b");
    if paths.iter().any(|p| rust.is_match(p)) && !commands.iter().any(|c| verify.is_match(c)) {
        missing.push("Rust commands");
    }
    let declaration = |name: &str| {
        re(&format!(
            r"(?im)^[ \t]*(?:[-*][ \t]+)?{name}[ \t]*:[ \t]*(\S[^\r\n]*)"
        ))
        .captures(section)
        .map(|c| c[1].trim().to_lowercase())
    };
    let impact = re(r"(?i)^(fix|refactor)(\([^)]+\))?!?:")
        .is_match(pr["title"].as_str().unwrap_or_default().trim());
    let shared = re(r"^kode/crates/kode-(memory|core|protocol|relay-protocol)/");
    if (impact || paths.iter().any(|p| shared.is_match(p))) && declaration("consumers").is_none() {
        missing.push("consumers");
    }
    if impact {
        for field in ["write source", "read source"] {
            if declaration(field).is_none() {
                missing.push(field);
            }
        }
        match declaration("fallback or guard removed").as_deref() {
            Some("yes") => {
                if matches!(
                    declaration("replacement invariant").as_deref(),
                    None | Some("none" | "n/a" | "na" | "-")
                ) {
                    missing.push("replacement invariant");
                }
            }
            Some("no") => {}
            _ => missing.push("fallback or guard removed"),
        }
    }
    json!({"missing":missing,"key":hash(&json!([1,task,url,pr]).to_string())})
}

#[test]
fn published_validation_and_revision_identity() {
    let body="## Local validation\nbase_sha: bbbbbbb\ncommands: node scripts/verify.mjs\npassed: 1 failed: 0 skipped: 0";
    let pr = json!({"number":1,"title":"feat: ship","state":"MERGED","files":[{"path":"test.rs"}],
        "headRefOid":"a".repeat(40),"baseRefOid":"b".repeat(40),"mergeCommit":{"oid":"c".repeat(40)},"body":body});
    let check = |p: &Value| review("task", "url", p);
    let first = check(&pr);
    assert_eq!(first["missing"], json!([]));
    for patch in [
        json!({"state":"CLOSED"}),
        json!({"files":[]}),
        json!({"mergeCommit":null}),
        json!({"state":"OPEN","isDraft":true}),
        json!({"baseRefOid":"d".repeat(40)}),
        json!({"body":body.replace("failed: 0","failed: 1")}),
        json!({"body":body.replace("verify.mjs","test.mjs")}),
        json!({"body":"## Validation\n## Other\n".to_owned()+&body[20..]}),
        json!({"title":"refactor: ship"}),
    ] {
        let mut changed = pr.clone();
        changed
            .as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        assert_ne!(check(&changed)["missing"], json!([]), "{patch}");
    }
    let mut changed = pr.clone();
    changed["headRefOid"] = json!("d".repeat(40));
    assert_ne!(check(&changed)["key"], first["key"]);
    assert_ne!(review("other", "url", &pr)["key"], first["key"]);
}
