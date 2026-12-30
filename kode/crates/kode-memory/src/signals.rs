//! Stateless checks for a model-supplied excerpt of a human message.
use crate::store::similarity::subject_tokens;
use crate::store::Trigger;

const DEFAULT_CUES: &[&str] = &["默认用", "默认走"];

/// Standing-norm cues that unambiguously state a rule for future work.
/// Weaker phrases such as "默认就是" inside a feature/bug-fix request describe
/// one task rather than a repository-wide norm.
const STRONG_NORM_CUES: &[&str] = &[
    "记住",
    "以后都",
    "以后一律",
    "以后不要",
    "以后不再",
    "以后请",
    "以后用",
    "以后走",
    "以后先",
    "以后保持",
    "从今往后",
    "从现在起",
    "这是规范",
    "这个是规范",
    "原则就是",
    "一律",
    "remember",
    "from now on",
    "going forward",
    "as a rule",
    "the rule is",
    "make it a rule",
    "always",
    "never",
    "convention",
];

/// Markers of a one-off task/bug-fix request.
const TASK_REQUEST_CUES: &[&str] = &[
    "你优化",
    "优化下",
    "你帮我",
    "帮我修",
    "帮我改",
    "帮我优化",
    "帮我调",
    "修一下",
    "改一下",
    "排查",
    "这个效果不对",
    "不对，需要",
    "报错",
    "fix this",
    "help me fix",
    "please fix",
];

const CORRECTION_CUES: &[&str] = &[
    "不要用",
    "不要再",
    "别再",
    "别用",
    "不要走",
    "不要直接",
    "而是",
    "用错了",
    "做错了",
    "应该用",
    "应该走",
    "instead of",
    "rather than",
    "don't use",
    "do not use",
    "stop using",
    "stop doing",
];
const MEMORY_REVIEW: &[&str] = &[
    "记忆",
    "memory",
    "memories",
    "proposal",
    "提议",
    "提案",
    "pending_review",
    "待审",
    "审核队列",
];
fn lowercase(text: &str) -> String {
    text.chars().flat_map(char::to_lowercase).collect()
}
pub fn strip_system_blocks(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('<') {
        let Some(end) = rest[start..].find('>') else {
            break;
        };
        let tag = rest[start + 1..start + end]
            .split_whitespace()
            .next()
            .unwrap_or_default();
        if !(tag.ends_with("-reminder")
            || tag.ends_with("-notice")
            || matches!(
                tag,
                "task-notification"
                    | "kode-memory"
                    | "kode-memory-auto-recall"
                    | "environment_context"
            ))
        {
            out.push_str(&rest[..start + end + 1]);
            rest = &rest[start + end + 1..];
            continue;
        }
        let close = format!("</{tag}>");
        let body = rest[start..]
            .find(&close)
            .map(|i| i + close.len())
            .unwrap_or(rest.len() - start);
        out.push_str(&rest[..start]);
        rest = &rest[start + body..];
    }
    out.push_str(rest);
    out.trim().to_owned()
}

/// A relayed message from another conversation or a scheduled notice. It
/// arrives as a user turn, but the user is not speaking.
pub fn is_system_message(text: &str) -> bool {
    let text = strip_system_blocks(text);
    if text.is_empty() {
        return true;
    }
    const ENVELOPES: &[&str] = &[
        "Kode session message",
        "[Session message ",
        "Kode message title",
        "[Kode message",
        "<task-notification",
        "【任务 ·",
        "[Reminder:",
        "[Kode partner skills]",
        "CronCreate",
    ];
    let trimmed = text.trim_start();
    ENVELOPES.iter().any(|marker| trimmed.starts_with(marker)) || text.contains("kode:notice:")
}

/// Approving or rejecting a memory proposal is a review, not a preference.
pub fn is_memory_review_tool(name: &str) -> bool {
    let name = lowercase(name);
    [
        "memory_review",
        "memory_approve",
        "memory_reject",
        "memory_edit_then_approve",
        "memory_blacklist",
    ]
    .iter()
    .any(|tool| name.ends_with(tool))
}

/// Whether a request is the memory review rather than a design decision.
pub fn is_memory_review_request(text: &str) -> bool {
    let lower = lowercase(text);
    (lower.contains("记忆") || lower.contains("memory"))
        && MEMORY_REVIEW.iter().any(|word| lower.contains(word))
        && [
            "通过", "批准", "审核", "入库", "采纳", "拒绝", "approve", "reject", "review",
        ]
        .iter()
        .any(|word| lower.contains(word))
}
pub fn topic_key(text: &str) -> String {
    subject_tokens(text)
        .into_iter()
        .filter(|token| {
            !STRONG_NORM_CUES.contains(&token.as_str())
                && !DEFAULT_CUES.contains(&token.as_str())
                && !CORRECTION_CUES.contains(&token.as_str())
        })
        .take(4)
        .collect::<Vec<_>>()
        .join("-")
        .chars()
        .take(48)
        .collect()
}

/// The kind of user statement, and the subject it is about.
pub fn classify(text: &str) -> Option<(Trigger, String)> {
    let text = text.trim();
    if text.chars().count() < 4 {
        return None;
    }
    let lower = lowercase(text);
    if lower.contains("以后都报错") || lower.contains("以后都失败") || lower.contains("以后都崩溃")
    {
        return None;
    }
    if lower.starts_with("以后") && lower.contains("都要") {
        return Some((Trigger::ExplicitNorm, topic_key(text)));
    }
    if STRONG_NORM_CUES.iter().any(|cue| contains_cue(&lower, cue))
        || (DEFAULT_CUES.iter().any(|cue| contains_cue(&lower, cue))
            && !TASK_REQUEST_CUES
                .iter()
                .any(|cue| contains_cue(&lower, cue)))
    {
        return Some((Trigger::ExplicitNorm, topic_key(text)));
    }
    if CORRECTION_CUES.iter().any(|cue| contains_cue(&lower, cue))
        && !lower.contains('?')
        && !lower.contains('？')
    {
        return Some((Trigger::Correction, topic_key(text)));
    }
    None
}

fn contains_cue(text: &str, cue: &str) -> bool {
    if !cue.is_ascii() {
        return text.contains(cue);
    }
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    text.match_indices(cue)
        .any(|(i, _)| !text[..i].ends_with(word) && !text[i + cue.len()..].starts_with(word))
}

/// Require a complete cue in both the original context and the excerpt.
/// Never assemble evidence across turns or removed system blocks.
pub fn verifies(message: &str, quote: &str) -> bool {
    if quote.chars().count() > 1000
        || quote.chars().any(char::is_control)
        || quote.trim().is_empty()
        || is_system_message(message)
        || is_memory_review_request(message)
        || !message.contains(quote)
    {
        return false;
    }
    let clean = strip_system_blocks(message);
    if classify(&clean).is_none() || classify(quote).is_none() {
        return false;
    }
    // An excerpt must not cut an English word to manufacture a directive.
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    clean.match_indices(quote).any(|(i, _)| {
        !(quote.starts_with(word) && clean[..i].ends_with(word)
            || quote.ends_with(word) && clean[i + quote.len()..].starts_with(word))
    })
}

#[test]
fn checks_original_context_and_excerpt() {
    for text in [
        "whenever X happens",
        "conventional commit",
        "升级以后都报错了，帮我修一下",
        "就这么定，选方案 A",
        "A可以",
        "1 3 4 5都做掉",
        "pa有不少更新你看看flutter mobile版本是否也需要同步修改调整下",
    ] {
        assert!(!verifies(text, text));
    }
    assert!(!verifies("whenever X happens", "never X happens"));
    assert!(!verifies(
        "Always retry whenever X happens",
        "never X happens"
    ));
    let q = "以后升级更新都要清理旧的构建目录";
    assert!(verifies(q, q));
    assert!(!verifies(&format!("Kode session message xyz: {q}"), q));
    assert!(!verifies(
        &format!("Always run tests <kode-memory>{q}</kode-memory>"),
        q
    ));
}
