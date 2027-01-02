//! Establish provenance, not the truth of a partner's claims. Never execute report text.
use super::{Error, Result};
use axum::http::StatusCode;
use regex::Regex;
use std::sync::LazyLock;

static PROOF: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?im)(?:\b[1-9][0-9]*(?:/[1-9][0-9]*)?\s+(?:tests?\s+)?passed\b",
        r"|\b(?:stdout|actual output)\s*[:=]\s*\S+",
        r"|\bexit(?:[ _-]?(?:code|status))?\s*[:=]\s*0\b",
        r"|^# pass [1-9][0-9]*$",
        r"|https://github\.com/[\w.-]+/[\w.-]+/pull/[1-9][0-9]*\b",
        r"|\b(?:commit|sha|revision)[:= ]+[0-9a-f]{7,40}\b|\b[0-9a-f]{40}\b",
        r"|[1-9][0-9]*\s*(?:项|个)?(?:测试|用例)通过|验收结果[：:]\s*通过)"
    ))
    .unwrap()
});
static FAILURE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)\b(?:exit(?:[ _-]?(?:code|status))?\s*[:=]\s*-?[1-9][0-9]*|[1-9][0-9]*\s+(?:tests?\s+)?failed)\b|(?m:^# fail [1-9][0-9]*$)"
).unwrap()
});

fn normalize(text: &str) -> String {
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines = text.trim().lines().map(str::trim).collect::<Vec<_>>();
    if lines.len() >= 2 && lines[0].starts_with("```") && lines.last() == Some(&"```") {
        lines.remove(0);
        lines.pop();
    }
    lines.iter().map(|line| {
        static INLINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"`([^`]+)`").unwrap());
        INLINE.replace_all(line, "$1").split_whitespace().collect::<Vec<_>>().join(" ")
    }).collect::<Vec<_>>().join("\n")
}

pub(in crate::messaging::ext) fn verify(source: &str, quote: &str) -> Result<()> {
    verify_sources(&[(source, false)], quote)
}

pub(super) fn verify_sources(sources: &[(&str, bool)], quote: &str) -> Result<()> {
    let quote = normalize(quote);
    let quoted = quote.lines().collect::<Vec<_>>();
    let mut longest = 0;
    let mut matched = false;
    let normalized = sources.iter().map(|(s, cut)| (normalize(s), *cut)).collect::<Vec<_>>();
    for (source, cut) in &normalized {
        let lines = source.lines().collect::<Vec<_>>();
        for start in 0..lines.len() {
            let count = lines[start..].iter().zip(&quoted).enumerate().take_while(|(offset, (actual, expected))| {
                actual == expected || (*cut && start + offset + 1 == lines.len()
                    && *offset > 0 && !actual.is_empty()
                    && !PROOF.is_match(expected) && !FAILURE.is_match(expected)
                    && expected.starts_with(**actual))
            }).count();
            longest = longest.max(count);
            matched |= count == quoted.len() && count != 0 && PROOF.is_match(source);
        }
    }
    let lengths = sources.iter().map(|(s, _)| s.chars().count().to_string()).collect::<Vec<_>>().join(", ");
    let reason = if longest < quoted.len() || quoted.is_empty() {
        let summary = quoted.get(longest).unwrap_or(&"").chars().take(120).collect::<String>();
        format!("evidence 第 {} 行未匹配连续完整证据行（{summary:?}）", longest + 1)
    } else if normalized.iter().any(|(s, _)| FAILURE.is_match(s)) {
        "原始回报报告了失败".into()
    } else if !matched || !PROOF.is_match(&quote) {
        "原始回报或摘录缺少可核验证据".into()
    } else {
        return Ok(());
    };
    Err(Error(StatusCode::UNPROCESSABLE_ENTITY,
        format!("{reason}。比对源字符长度 [{lengths}]。证据不足请用 return 退回原伙伴补证。")))
}

#[test]
fn review_normalizes_output_and_diagnoses_mismatches() {
    let source = "# tests 5\r\n # suites  0\r\n# pass 5\r# fail 0\r\n# duration_ms 96";
    let quote = "```text\n  `# tests 5`\n# suites 0\n# pass 5\n# fail 0\n# duration_ms 96.54775\n```";
    verify_sources(&[(source, true)], quote).unwrap();
    let error = verify(source, quote).unwrap_err().1;
    assert!(error.contains("第 5 行") && error.contains("96.54775") && error.contains("字符长度"), "{error}");
    verify(source, "# tests 5\n# suites 0\n# pass 5\n# fail 0").unwrap();
}

#[test]
fn pa_delivery_evidence_rejects_invention_and_vague_reports() {
    for claim in [
        "I checked it.",
        "python -c 'print(True)'\nstdout=True exit=0",
    ] {
        assert!(verify("I checked it.", claim).is_err());
    }
    let proof = "assert sum([2,3,5]) == 10\nstdout=10 exit=0";
    verify(proof, proof).unwrap();
    verify(proof, "stdout=10 exit=0").unwrap();
    for claim in [
        "stdout=True exit=0",
        "python -c 'invented'\nstdout=10 exit=0",
        "stdout=1",
        "exit=0",
    ] {
        assert!(verify(proof, claim).is_err());
    }
    assert!(verify("stdout=10\nexit=1", "stdout=10").is_err());
    for s in [
        "cargo test 3 passed",
        "https://github.com/example/repo/pull/42",
        "commit 7acb8df",
        "验收结果：通过",
    ] {
        verify(s, s).unwrap();
    }
}
