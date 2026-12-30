use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;
fn tag(s: &str) -> Option<&'static str> {
    match s.trim().to_ascii_lowercase().as_str() {
        "feat" | "feature" | "add" | "impl" | "refactor" | "perf" | "enhance" | "需求" | "功能" => {
            Some("feat")
        }
        "bug" | "fix" | "hotfix" | "debug" | "crash" | "issue" | "缺陷" | "修复" => Some("bug"),
        "mr" | "pr" | "review" | "cr" | "merge" | "评审" => Some("mr"),
        "ops" | "deploy" | "release" | "ci" | "cd" | "infra" | "ota" | "chore" | "build"
        | "运维" | "部署" | "发布" => Some("ops"),
        "spec" | "design" | "ui" | "ux" | "prd" | "rfc" | "arch" | "设计" | "方案" => {
            Some("spec")
        }
        "audit" | "research" | "analyze" | "analysis" | "investigate" | "docs" | "check"
        | "调研" | "审计" | "分析" => Some("audit"),
        _ => None,
    }
}
fn parse(s: &str) -> Option<(&'static str, &str)> {
    let (head, rest) = if let Some(t) = s.strip_prefix('[') {
        t.split_once(']')?
    } else {
        s.split_once(['-', ':', '：', '—', '–'])?
    };
    let rest = rest.trim();
    (!rest.is_empty()).then_some((tag(head)?, rest))
}
pub(crate) fn intent_of(s: &str) -> Option<&'static str> {
    parse(s.trim()).map(|p| p.0)
}
fn shorten(s: &str) -> String {
    if s.width() <= 48 {
        return s.into();
    }
    let (mut width, mut end, mut boundary) = (0, 0, None);
    for (i, g) in s.grapheme_indices(true) {
        width += g.width();
        if width > 47 {
            break;
        }
        end = i + g.len();
        if width >= 32 && " ,.;:!?，。；：！？、/—–-".contains(g) && s[..i].width() >= 32
        {
            boundary = Some(i)
        }
    }
    format!("{}…", s[..boundary.unwrap_or(end)].trim_end())
}
pub(crate) fn normalize(raw: &str, explicit: Option<&str>) -> Option<String> {
    let line = raw
        .split(['\r', '\n', '\u{2028}', '\u{2029}'])
        .map(|l| {
            l.split(|c: char| c.is_control() || c.is_whitespace())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ")
        })
        .find(|l| !l.is_empty())?;
    let (intent, detail) = parse(&line).map_or((None, line.as_str()), |(i, d)| (Some(i), d));
    let text = shorten(detail);
    let Some(i) = explicit.and_then(tag).or(intent) else {
        return Some(text);
    };
    let label = if i == "mr" {
        "MR".to_string()
    } else {
        format!("{}{}", i[..1].to_uppercase(), &i[1..])
    };
    Some(format!("{label}-{text}"))
}
#[test]
fn title_contract() {
    for title in [
        "Bug-Memory Graph Node Size",
        "Claude-Code Hook",
        "UTF-8 Parser",
        "iOS/Android",
        "Feat-",
        "Node-20",
        "iOS-Build",
        "帮我看看今天构建为什么慢",
    ] {
        assert_eq!(normalize(title, None).unwrap(), title)
    }
    assert_eq!(
        normalize("\n [fix]  UI/UX  修复\nignored", Some("pr")).unwrap(),
        "MR-UI/UX 修复"
    );
    assert_eq!(normalize("\0\n ", None), None);
    assert_eq!(
        normalize(&format!("Bug-{}", "中".repeat(25)), None).unwrap(),
        format!("Bug-{}…", "中".repeat(23))
    );
    assert_eq!("👩‍💻é中".width(), 5);
}
