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
        r"|https://github\.com/[\w.-]+/[\w.-]+/pull/[1-9][0-9]*\b",
        r"|\b(?:commit|sha|revision)[:= ]+[0-9a-f]{7,40}\b|\b[0-9a-f]{40}\b",
        r"|[1-9][0-9]*\s*(?:项|个)?(?:测试|用例)通过|验收结果[：:]\s*通过)"
    ))
    .unwrap()
});
static FAILURE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)\b(?:exit(?:[ _-]?(?:code|status))?\s*[:=]\s*-?[1-9][0-9]*|[1-9][0-9]*\s+(?:tests?\s+)?failed)\b"
).unwrap()
});

pub(in crate::messaging::ext) fn verify(source: &str, quote: &str) -> Result<()> {
    let reject = |reason: &str| {
        Error(
            StatusCode::UNPROCESSABLE_ENTITY,
            format!("{reason}。不得编造命令或输出。证据不足请用 return 退回原伙伴补证。"),
        )
    };
    let source = source.replace("\r\n", "\n");
    let quote = quote.replace("\r\n", "\n");
    if !PROOF.is_match(&source) || FAILURE.is_match(&source) {
        return Err(reject("原始回报缺少可核验证据或报告了失败"));
    }
    // Require complete consecutive lines. A substring could turn exit=01 into exit=0.
    if quote.trim().is_empty()
        || !PROOF.is_match(&quote)
        || !format!("\n{}\n", source.trim()).contains(&format!("\n{}\n", quote.trim()))
    {
        return Err(reject(
            "evidence 必须逐字摘录原始回报或任务板的连续完整证据行，不得添加结论",
        ));
    }
    Ok(())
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
