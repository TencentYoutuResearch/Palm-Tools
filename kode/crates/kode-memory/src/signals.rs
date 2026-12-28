//! Recognition of the user's own rules inside a conversation, for the host
//! that watches it. Nothing here trusts an agent's summary: a rule is only the
//! user's verbatim words from a real user message, paired with the decision a
//! partner raised or with the agent's choice the user overruled.
//!
//! While a subject is still under discussion the latest statement replaces the
//! earlier one in a per-conversation slot. A slot reaches the vault only once
//! it has settled: the plan was carried out, the user moved on to another
//! subject, or the conversation went idle.
use crate::store::similarity::subject_tokens;
use crate::store::{Signal, Trigger};
use crate::{Kind, Scope};
use serde::Deserialize;
use std::collections::HashMap;

const QUOTE_CHARS: usize = 1200;
const CONTEXT_CHARS: usize = 160;
const MAX_SLOTS: usize = 8;

/// One host turn, already sanitized by the host. Only real user messages may
/// appear in `user`; relayed reports and notices are dropped before this point
/// and again by [`is_system_message`].
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct Window {
    pub id: String,
    pub user: Vec<UserText>,
    /// Bounded assistant text of this turn, in order.
    pub assistant: Vec<String>,
    /// Questions the agent asked through a question tool.
    pub questions: Vec<Question>,
    /// The turn approved, rejected or edited a memory proposal.
    pub review_action: bool,
    /// An edit or write succeeded in this turn.
    pub landed: bool,
}

/// A user message as the host recorded it.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct UserText {
    pub id: String,
    pub text: String,
}

/// A question tool call: the tool name and its serialized arguments.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct Question {
    pub tool: String,
    pub text: String,
}

/// A settled statement of the user's, ready for the vault.
#[derive(Clone, Debug, PartialEq)]
pub struct Slot {
    pub trigger: Trigger,
    pub topic_key: String,
    /// The user's final words, verbatim.
    pub quote: String,
    /// What the statement answers, or the choice it overrules.
    pub context: String,
    pub message_ids: Vec<String>,
    /// How many times the user restated it before it settled.
    pub flips: usize,
}

/// The note made from a slot.
#[derive(Clone, Debug, PartialEq)]
pub struct Composed {
    pub body: String,
    pub kind: Kind,
    pub title: String,
}

/// A decision the partner raised and the user has not answered yet.
struct Pending {
    topic_key: String,
    summary: String,
    /// Several decisions in one request, numbered as the partner numbered them.
    items: Vec<(usize, String)>,
    /// The request is the memory review itself; its answer is not a preference.
    memory_review: bool,
}

#[derive(Default)]
struct Session {
    pending: Option<Pending>,
    slots: Vec<(Slot, Vec<String>)>,
    /// Tail of the agent's last answer, for a correction's context.
    prior: String,
}

/// Per-conversation draft slots. One tracker serves every conversation of a
/// host; sessions are independent and are forgotten when they close.
#[derive(Default)]
pub struct NormTracker {
    sessions: HashMap<String, Session>,
}

const MODAL: &[&str] = &[
    "必须", "一律", "不要", "禁止", "严禁", "永远", "不得", "always", "never", "must",
];

/// The user stating a rule for the future.
const NORM_CUES: &[&str] = &[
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
    "就按这个来",
    "就这么定",
    "定下来了",
    "原则就是",
    "默认就",
    "默认用",
    "默认走",
    "默认是",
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

/// Short status queries that ask for progress rather than answering a decision.
const STATUS_PINGS: &[&str] = &[
    "进展",
    "进度",
    "状态",
    "继续",
    "怎么样",
    "怎么样了",
    "好了吗",
    "完成了吗",
    "status",
    "progress",
    "update",
    "ping",
    "continue",
];

/// "B, not A": the user names what the agent did and what to do instead.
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

/// A later message that changes an earlier decision.
const FLIP_CUES: &[&str] = &[
    "改选",
    "还是选",
    "重新选",
    "改主意",
    "变更决定",
    "不用方案",
    "switch to",
    "change my mind",
    "on second thought",
];

/// A decision that outlives the turn is about one of these.
const POLICY: &[&str] = &[
    "采用",
    "使用",
    "默认",
    "以后",
    "一律",
    "自动",
    "手动",
    "策略",
    "保留",
    "启用",
    "禁用",
    "开启",
    "关闭",
    "切换",
    "删除",
    "合并",
    "拆分",
    "迁移",
    "部署",
    "发布",
    "keep",
    "use",
    "switch",
    "default",
    "enable",
    "disable",
    "remove",
    "merge",
    "split",
    "deploy",
    "release",
    "automatic",
    "manual",
];

/// Phrases that ask permission for the next step, not a decision for the future.
const NOT_A_DECISION: &[&str] = &[
    "继续吗",
    "是否继续",
    "要继续",
    "需要我继续",
    "可以继续",
    "我继续",
    "还有其他",
    "还有什么",
    "需要帮助",
    "可以开始吗",
    "准备好了吗",
    "是否清楚",
    "明白吗",
    "anything else",
    "shall i continue",
    "continue?",
    "写进 memory",
    "写入记忆",
    "memory.md",
    "memory_propose",
    "记下来",
    "保存到记忆",
    "提交 pr",
    "创建 pr",
    "open a pr",
    "创建分支",
    "开始实现",
    "开始修改",
    "需要我修改",
    "需要我改",
    "要我改",
    "apply the change",
];

/// The request is the memory review itself.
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

/// An answer that leaves the choice to the agent settles nothing.
const DEFERRED: &[&str] = &[
    "你决定",
    "你来定",
    "你来决定",
    "你来选",
    "你看着办",
    "都行",
    "随便",
    "随你",
    "都可以",
    "无所谓",
    "你选",
    "你定",
    "you decide",
    "up to you",
    "either is fine",
    "i don't care",
];

/// The user is asked to choose.
const ASKING: &[&str] = &[
    "需要你",
    "需要您",
    "需要用户",
    "需要人",
    "请你",
    "请您",
    "待你",
    "待您",
    "拍板",
    "决定",
    "选择",
    "确认",
    "定一下",
    "定夺",
    "你定",
    "要不要",
    "是否",
    "选哪",
    "哪个方案",
    "倾向",
    "which",
    "decide",
    "decision",
    "choose",
    "pick",
    "options",
    "prefer",
    "do you want",
    "should we",
    "shall we",
];

fn lowercase(text: &str) -> String {
    text.chars().flat_map(char::to_lowercase).collect()
}

fn has_modal(text: &str) -> bool {
    let lower = lowercase(text);
    MODAL.iter().any(|word| lower.contains(word))
}

fn clip(text: &str, max: usize) -> String {
    let mut out: String = text.trim().chars().take(max).collect();
    if out.chars().count() < text.trim().chars().count() {
        out.push('…');
    }
    out
}

/// Text a harness or the host injected into a user turn.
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
        if !(tag.ends_with("-reminder") || tag.ends_with("-notice") || tag == "task-notification") {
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

/// Numbered lines such as `1. 正文` or `2、正文`, in order.
pub fn numbered_items(text: &str) -> Vec<(usize, String)> {
    let mut items = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim_start();
        let digits: String = trimmed.chars().take_while(|c| c.is_ascii_digit()).collect();
        if digits.is_empty() || digits.len() > 3 {
            continue;
        }
        let Some(rest) = trimmed[digits.len()..].strip_prefix(['.', '、', ')', '）', ':', '：'])
        else {
            continue;
        };
        if !rest.trim().is_empty() {
            items.push((digits.parse().unwrap_or(0), rest.trim_end().to_owned()));
        }
    }
    items
}

/// Lines that list alternatives: `A) …`, `B、…`, `- [ ] …`.
fn option_lines(text: &str) -> usize {
    text.lines()
        .filter(|line| {
            let line = line.trim_start();
            let lower = lowercase(line);
            let marker = line.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
                && lower[1..]
                    .trim_start()
                    .starts_with([')', '、', '.', '：', ':'])
                || line.starts_with("- [ ]")
                || line.starts_with("☐");
            marker
        })
        .count()
}

/// Explicit choice phrasing in a question to the user.
const CHOICE_ASKING: &[&str] = &[
    "要不要",
    "是否",
    "选哪",
    "哪个方案",
    "倾向",
    "which",
    "choose",
    "pick",
    "do you want",
    "should we",
    "shall we",
];

/// Whether a text offers the user a real choice.
fn offers_choice(text: &str) -> bool {
    let lower = lowercase(text);
    let has_question_mark = text.contains('?') || text.contains('？');
    numbered_items(text).len() >= 2
        || option_lines(text) >= 2
        || (["还是", "或者", " versus ", " vs ", " or "]
            .iter()
            .any(|c| lower.contains(c))
            && ["方案", "选项", "option", "approach"]
                .iter()
                .any(|c| lower.contains(c)))
        || (has_question_mark
            && CHOICE_ASKING.iter().any(|cue| lower.contains(cue))
            && POLICY.iter().any(|word| lower.contains(word)))
}

/// Whether a user message merely pings for status or asks a question back
/// instead of answering a pending decision.
fn is_non_answer(text: &str, pending: &Pending) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return true;
    }
    let lower = lowercase(trimmed);
    if trimmed.ends_with('?') || trimmed.ends_with('？') {
        return true;
    }
    if STATUS_PINGS.contains(&lower.as_str()) {
        return true;
    }
    let has_option_pick = trimmed.chars().count() <= 6
        && trimmed
            .chars()
            .any(|c| c.is_ascii_digit() || matches!(c, 'A'..='D' | 'a'..='d'));
    if trimmed.chars().count() < 4 && !has_option_pick {
        return true;
    }
    if pending.items.len() >= 2 {
        let answers = numbered_items(trimmed);
        let mentions_choice = ["选", "方案", "都行", "都要", "都要做", "不", "要", "option"]
            .iter()
            .any(|cue| lower.contains(cue))
            || has_option_pick;
        if answers.is_empty() && !mentions_choice {
            return true;
        }
    }
    false
}

/// The decision request in an agent's message, if it asks the user to choose.
fn decision_request(text: &str) -> Option<(String, Vec<(usize, String)>)> {
    let lower = lowercase(text);
    if !ASKING.iter().any(|cue| lower.contains(cue)) || !offers_choice(text) {
        return None;
    }
    if NOT_A_DECISION.iter().any(|cue| lower.contains(cue))
        && !POLICY.iter().any(|word| lower.contains(word))
    {
        return None;
    }
    let is_item = |line: &str| {
        line.trim_start()
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_digit())
    };
    let summary = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !is_item(line))
        .find(|line| {
            let line = lowercase(line);
            ASKING.iter().any(|cue| line.contains(cue))
        })
        .or_else(|| {
            text.lines()
                .map(str::trim)
                .find(|line| !line.is_empty() && !is_item(line))
        })
        .unwrap_or("需要决定的事项");
    Some((clip(summary, CONTEXT_CHARS), numbered_items(text)))
}

/// The request inside a question tool's arguments: the question, its options
/// and, when it asks several questions, each one as an item.
fn question_tool(text: &str) -> Option<(String, Vec<String>, Vec<(usize, String)>)> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    let questions = value.get("questions")?.as_array()?;
    let texts: Vec<String> = questions
        .iter()
        .map(|q| {
            q.get("question")
                .or_else(|| q.get("header"))
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_owned()
        })
        .collect();
    if texts.is_empty() || texts.iter().all(|t| t.trim().is_empty()) {
        return None;
    }
    let options: Vec<String> = questions
        .first()
        .and_then(|q| q.get("options"))
        .and_then(|o| o.as_array())
        .map(|options| {
            options
                .iter()
                .filter_map(|o| o.get("label").and_then(|l| l.as_str()))
                .take(6)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let items: Vec<_> = texts
        .iter()
        .enumerate()
        .filter(|(_, text)| !text.trim().is_empty())
        .map(|(i, text)| (i + 1, text.clone()))
        .collect();
    let summary = match texts.as_slice() {
        [one] => one.clone(),
        _ => format!("伙伴提出的 {} 个问题", texts.len()),
    };
    Some((summary, options, items))
}

/// A stable name for the subject of a statement, from its significant tokens.
pub fn topic_key(text: &str) -> String {
    subject_tokens(text)
        .into_iter()
        .filter(|token| {
            !NORM_CUES.contains(&token.as_str()) && !CORRECTION_CUES.contains(&token.as_str())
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
    if NORM_CUES.iter().any(|cue| lower.contains(cue)) {
        let strong = STRONG_NORM_CUES.iter().any(|cue| lower.contains(cue));
        let task_request = TASK_REQUEST_CUES.iter().any(|cue| lower.contains(cue));
        if strong || !task_request {
            return Some((Trigger::ExplicitNorm, topic_key(text)));
        }
    }
    if CORRECTION_CUES.iter().any(|cue| lower.contains(cue))
        && !lower.contains('?')
        && !lower.contains('？')
    {
        return Some((Trigger::Correction, topic_key(text)));
    }
    None
}

/// Whether a later message is still about the same subject as a held slot.
fn same_subject(tokens: &[String], text: &str) -> bool {
    let tokens: Vec<&String> = tokens.iter().take(6).collect();
    if tokens.is_empty() {
        return true;
    }
    let other = subject_tokens(text);
    tokens.iter().filter(|t| other.contains(t)).count() * 3 >= tokens.len()
}

/// Turn a settled statement into a note. The user's words are kept verbatim;
/// the surrounding lines only record where they came from.
pub fn compose(slot: &Slot) -> Composed {
    let kind = if has_modal(&slot.quote) {
        Kind::Invariant
    } else {
        Kind::Preference
    };
    let context = clip(&slot.context, CONTEXT_CHARS);
    match slot.trigger {
        Trigger::Decision => {
            const REASON: &[&str] = &[
                "因为",
                "由于",
                "以免",
                "避免",
                "否则",
                "不然",
                "这样",
                "以便",
                "考虑到",
                "毕竟",
                "because",
                "since ",
                "so that",
                "otherwise",
                "to avoid",
                "in case",
            ];
            let quote = slot.quote.trim();
            let (conclusion, reason) = match REASON
                .iter()
                .filter_map(|marker| quote.find(marker).filter(|i| *i >= 2))
                .min()
            {
                // "选 B，因为 …": the reason is marked.
                Some(i) => (quote[..i].trim().to_owned(), quote[i..].trim().to_owned()),
                // "选 B，A 太慢": a second clause that explains the first is the reason.
                None => match quote.find(['，', ',', '；', ';']) {
                    Some(i) if i <= 24 => {
                        let rest = quote[i..].trim_start_matches(['，', ',', '；', ';']).trim();
                        (
                            quote[..i].trim().to_owned(),
                            if rest.chars().count() >= 6 {
                                rest.to_owned()
                            } else {
                                String::new()
                            },
                        )
                    }
                    _ => (quote.to_owned(), String::new()),
                },
            };
            let rule = if conclusion.is_empty() {
                quote
            } else {
                conclusion.as_str()
            };
            let why = if reason.is_empty() {
                if context.is_empty() {
                    "用户在对话中明确拍板的决策结论。".to_owned()
                } else {
                    format!("回答伙伴的决策请求「{context}」。")
                }
            } else {
                reason
            };
            let how = (!context.is_empty())
                .then(|| format!("再遇到「{context}」时按此结论执行，除非用户明确改口。"));
            Composed {
                body: crate::mcp_server::format_structured_memory_body(
                    rule,
                    &why,
                    how.as_deref(),
                ),
                kind,
                title: if context.is_empty() {
                    clip(rule, 48)
                } else {
                    format!("决策：{}", clip(&slot.context, 40))
                },
            }
        }
        Trigger::Correction => {
            let rule = slot.quote.trim();
            let why = if context.is_empty() {
                "按用户纠正后的做法执行。".to_owned()
            } else {
                format!("用户纠正了此前做法「{context}」。")
            };
            let how = (!context.is_empty())
                .then(|| format!("按用户纠正后的做法执行，不再采用「{context}」。"));
            Composed {
                body: crate::mcp_server::format_structured_memory_body(
                    rule,
                    &why,
                    how.as_deref(),
                ),
                kind,
                title: clip(&slot.quote, 48),
            }
        }
        _ => Composed {
            body: slot.quote.trim().to_owned(),
            kind,
            title: clip(&slot.quote, 48),
        },
    }
}

/// The trusted signal and evidence for a settled statement.
pub fn signal(slot: &Slot) -> Signal {
    Signal {
        trigger: slot.trigger,
        topic_key: Some(slot.topic_key.clone()),
        quote: Some(slot.quote.clone()),
        ..Default::default()
    }
}

/// Evidence that names where the user said it: the conversation, the messages
/// and, for a project scope, the project.
pub fn evidence(session: &str, slot: &Slot, scope: &str) -> Vec<String> {
    let mut out = vec![format!("session:{session}")];
    out.extend(
        slot.message_ids
            .iter()
            .take(8)
            .map(|id| format!("message:{id}")),
    );
    if let Ok(Scope::Project(slug)) = Scope::parse(scope) {
        out.push(format!("project:{slug}"));
    }
    out
}

impl NormTracker {
    pub fn new() -> Self {
        Self::default()
    }

    /// Statements still waiting for their subject to settle.
    pub fn held(&self, session: &str) -> usize {
        self.sessions.get(session).map_or(0, |s| s.slots.len())
    }

    /// Drop the state of a closed conversation. Call after [`Self::release`].
    pub fn forget(&mut self, session: &str) {
        self.sessions.remove(session);
    }

    /// Record one turn and return the statements that settled in it.
    pub fn ingest(&mut self, session: &str, window: &Window) -> Vec<Slot> {
        let state = self.sessions.entry(session.to_owned()).or_default();
        let mut released = Vec::new();
        let real: Vec<(String, String)> = window
            .user
            .iter()
            .map(|u| (u.id.clone(), strip_system_blocks(&u.text)))
            .filter(|(_, text)| !text.is_empty() && !is_system_message(text))
            .collect();
        // What the user said this turn, by slot. A statement is only final
        // once nothing later in the conversation revisits it.
        let mut touched: Vec<usize> = Vec::new();
        let mut later: Vec<String> = Vec::new();
        for (id, text) in &real {
            if window.review_action {
                // "approve" answers the vault. It says nothing about preferences.
                later.push(text.clone());
                continue;
            }
            if let Some(pending) = state.pending.take() {
                if pending.memory_review
                    || DEFERRED.iter().any(|cue| lowercase(text).contains(cue))
                    || is_non_answer(text, &pending)
                {
                    later.push(text.clone());
                    continue;
                }
                for (key, context, quote) in conclusions(&pending, text) {
                    touched.push(upsert(
                        &mut state.slots,
                        &mut released,
                        Slot {
                            trigger: Trigger::Decision,
                            topic_key: key,
                            quote: clip(&quote, QUOTE_CHARS),
                            context,
                            message_ids: vec![id.clone()],
                            flips: 0,
                        },
                    ));
                }
                later.push(quote_of(&pending, text));
                continue;
            }
            if let Some((trigger, key)) = classify(text) {
                let context = if trigger == Trigger::Correction {
                    state.prior.clone()
                } else {
                    String::new()
                };
                touched.push(upsert(
                    &mut state.slots,
                    &mut released,
                    Slot {
                        trigger,
                        topic_key: key,
                        quote: clip(text, QUOTE_CHARS),
                        context,
                        message_ids: vec![id.clone()],
                        flips: 0,
                    },
                ));
                later.push(text.clone());
            } else if DEFERRED.iter().any(|cue| lowercase(text).contains(cue)) {
                later.push(text.clone());
            } else if FLIP_CUES.iter().any(|cue| lowercase(text).contains(cue)) {
                // "还是选 B 吧": the latest decision is restated, not a new one.
                match state
                    .slots
                    .iter_mut()
                    .rev()
                    .find(|(slot, _)| slot.trigger == Trigger::Decision)
                {
                    Some((slot, tokens)) => {
                        slot.quote = clip(text, QUOTE_CHARS);
                        slot.flips += 1;
                        slot.message_ids.push(id.clone());
                        *tokens = subject_tokens(&slot.quote);
                        touched.push(state.slots.len());
                    }
                    None => later.push(text.clone()),
                }
            } else {
                later.push(text.clone());
            }
        }
        if window.review_action {
            state.pending = None;
        }

        // Questions asked at the end of the turn wait for the next user message.
        for question in &window.questions {
            if is_memory_review_tool(&question.tool) {
                state.pending = None;
            } else if is_memory_review_request(&question.text) {
                state.pending = Some(Pending {
                    topic_key: String::new(),
                    summary: String::new(),
                    items: vec![],
                    memory_review: true,
                });
            } else if let Some((summary, options, items)) = question_tool(&question.text) {
                let label = if options.is_empty() {
                    summary.clone()
                } else {
                    format!("{summary}（{}）", options.join(" / "))
                };
                state.pending = Some(Pending {
                    topic_key: topic_key(&summary),
                    summary: clip(&label, CONTEXT_CHARS),
                    items: if items.len() >= 2 { items } else { vec![] },
                    memory_review: false,
                });
            }
        }
        if let Some(last) = window.assistant.last() {
            state.prior = clip(last, CONTEXT_CHARS);
        }
        for text in &window.assistant {
            if let Some((summary, items)) = decision_request(text) {
                let memory_review = is_memory_review_request(text);
                state.pending = Some(Pending {
                    topic_key: topic_key(&summary),
                    summary: if memory_review {
                        String::new()
                    } else {
                        summary
                    },
                    items: if memory_review { vec![] } else { items },
                    memory_review,
                });
            }
        }

        // Settle what this turn did not touch.
        let mut kept = Vec::new();
        let slots = std::mem::take(&mut state.slots);
        for (index, (slot, tokens)) in slots.into_iter().enumerate() {
            let untouched = !touched.contains(&index);
            let moved_on = untouched && later.iter().any(|text| !same_subject(&tokens, text))
                || untouched
                    && state.pending.as_ref().is_some_and(|p| {
                        !p.memory_review
                            && !p.summary.is_empty()
                            && !same_subject(&tokens, &p.summary)
                    });
            if untouched && (window.landed || moved_on) {
                released.push(slot);
            } else {
                kept.push((slot, tokens));
            }
        }
        state.slots = kept;
        released
    }

    /// Hand over every statement still held for a conversation and clear any
    /// unanswered pending question so it cannot capture an unrelated reply later.
    pub fn release(&mut self, session: &str) -> Vec<Slot> {
        self.sessions
            .get_mut(session)
            .map(|state| {
                state.pending = None;
                std::mem::take(&mut state.slots)
                    .into_iter()
                    .map(|(slot, _)| slot)
                    .collect()
            })
            .unwrap_or_default()
    }
}

/// The user's answers to a request: one per listed item, or the whole message.
fn conclusions(pending: &Pending, text: &str) -> Vec<(String, String, String)> {
    if pending.items.len() >= 2 {
        let answers = numbered_items(text);
        if answers.len() >= 2 {
            return pending
                .items
                .iter()
                .filter_map(|(number, item)| {
                    // "1. 选 A" answers item 1; an answer without a number is skipped.
                    let answer = answers.iter().find(|(n, _)| n == number)?;
                    Some((
                        format!("{}#{number}", pending.topic_key),
                        item.trim().to_owned(),
                        answer.1.clone(),
                    ))
                })
                .collect();
        }
    }
    vec![(
        pending.topic_key.clone(),
        pending.summary.clone(),
        text.to_owned(),
    )]
}

fn quote_of(pending: &Pending, text: &str) -> String {
    if pending.items.len() >= 2 {
        return text.to_owned();
    }
    text.to_owned()
}

/// Add a statement to a slot: the one about the same subject if there is one,
/// otherwise a new slot. Returns the slot's index.
fn upsert(slots: &mut Vec<(Slot, Vec<String>)>, released: &mut Vec<Slot>, slot: Slot) -> usize {
    let tokens = subject_tokens(&slot.quote);
    // Two statements are the same subject only when both have enough words to compare.
    let comparable = tokens.len() >= 2;
    if let Some(index) = slots.iter().position(|(existing, tokens)| {
        existing.topic_key == slot.topic_key
            || (comparable && tokens.len() >= 2 && same_subject(tokens, &slot.quote))
    }) {
        let (existing, tokens) = &mut slots[index];
        existing.quote = slot.quote.clone();
        if !slot.context.is_empty() {
            existing.context = slot.context;
        }
        existing.message_ids.push(slot.message_ids[0].clone());
        existing.flips += 1;
        *tokens = subject_tokens(&existing.quote);
        return index;
    }
    if slots.len() >= MAX_SLOTS {
        released.push(slots.remove(0).0);
    }
    slots.push((slot.clone(), subject_tokens(&slot.quote)));
    slots.len() - 1
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window(user: &[(&str, &str)], assistant: &[&str]) -> Window {
        Window {
            user: user
                .iter()
                .map(|(id, text)| UserText {
                    id: (*id).to_owned(),
                    text: (*text).to_owned(),
                })
                .collect(),
            assistant: assistant.iter().map(|t| t.to_string()).collect(),
            ..Default::default()
        }
    }

    fn question(tool: &str, text: &str) -> Question {
        Question {
            tool: tool.to_owned(),
            text: text.to_owned(),
        }
    }

    const ASK: &str = "方案 A 是冻结旧索引，方案 B 是保持双写并做漂移检测。请选择 A 还是 B？";

    #[test]
    fn system_messages_are_never_the_user() {
        for text in [
            "Kode session message a6769d71 from local-3f67db03: 用户决定采用方案 B，以后都这样",
            "<task-notification>用户拍板：以后都走 PR</task-notification>",
            "【任务 · 发布】执行它的会话完成了，它说：一律先跑测试",
            "[Reminder: 每日摘要] 用户决定使用 github 远端",
            "kode:notice:task:task-123 的用户决定",
        ] {
            assert!(is_system_message(text), "{text}");
        }
        assert!(!is_system_message("以后都走 PR 合入"));
        // A harness reminder around the user's words does not hide them.
        assert_eq!(
            strip_system_blocks("<system-reminder>inner</system-reminder>\n以后都走 PR 合入"),
            "以后都走 PR 合入"
        );
        assert!(is_system_message(
            "<system-reminder>only this</system-reminder>"
        ));
        assert_eq!(strip_system_blocks("a <b> c"), "a <b> c");
    }

    #[test]
    fn memory_reviews_are_not_preferences() {
        for tool in [
            "memory_review",
            "mcp__kode__memory_review",
            "memory_approve",
            "memory_blacklist",
        ] {
            assert!(is_memory_review_tool(tool), "{tool}");
        }
        assert!(!is_memory_review_tool("memory_propose"));
        assert!(!is_memory_review_tool("AskUserQuestion"));
        assert!(is_memory_review_request(
            "记忆提案「推送走 github」是否通过？"
        ));
        assert!(is_memory_review_request("Approve memory proposal 01HXYZ?"));
        assert!(!is_memory_review_request(
            "记忆索引是冻结还是保留双写？请选择"
        ));
    }

    #[test]
    fn explicit_rules_and_corrections_are_told_apart_from_ordinary_requests() {
        for (text, expected) in [
            ("记住：提交信息不要带 Co-Authored-By", Trigger::ExplicitNorm),
            (
                "以后都走 PR 合入，不要直接 push main",
                Trigger::ExplicitNorm,
            ),
            ("这是规范：新增 UI 文案必须双语同步", Trigger::ExplicitNorm),
            ("Always run the tests before pushing", Trigger::ExplicitNorm),
            ("默认用 tclaude hy4 做打包部署", Trigger::ExplicitNorm),
        ] {
            assert_eq!(classify(text).map(|(t, _)| t), Some(expected), "{text}");
        }
        assert_eq!(
            classify("不要用 marxwang 作 author，统一用 gnoxia").map(|(t, _)| t),
            Some(Trigger::Correction)
        );
        for text in [
            "把按钮改成蓝色",
            "这个测试失败了",
            "帮我看下这个报错",
            "继续",
            "好的",
        ] {
            assert_eq!(classify(text), None, "{text}");
        }
    }

    #[test]
    fn a_decision_is_paired_with_the_users_answer_and_settles_when_the_plan_lands() {
        let mut tracker = NormTracker::new();
        assert!(tracker.ingest("s", &window(&[], &[ASK])).is_empty());
        let held = tracker.ingest("s", &window(&[("m1", "选方案 B，A 会让旧索引失效")], &[]));
        assert!(
            held.is_empty(),
            "a decision waits until the subject settles"
        );
        assert_eq!(tracker.held("s"), 1);
        let settled = tracker.ingest(
            "s",
            &Window {
                landed: true,
                ..window(&[("m2", "好，开始吧")], &["开始实现 B"])
            },
        );
        assert_eq!(settled.len(), 1);
        assert_eq!(settled[0].trigger, Trigger::Decision);
        assert_eq!(settled[0].quote, "选方案 B，A 会让旧索引失效");
        assert_eq!(settled[0].message_ids, ["m1"]);
        let composed = compose(&settled[0]);
        assert!(composed.body.starts_with("**Rule:**\n选方案 B\n\n**Why:**\nA 会让旧索引失效\n\n**How:**\n再遇到「方案 A 是冻结旧索引"), "{}", composed.body);
        assert!(!composed.body.contains("**决策：**") && !composed.body.contains("**How to apply:**"));
        assert_eq!(composed.kind, Kind::Preference);
        assert_eq!(settled[0].flips, 0);
    }

    #[test]
    fn a_decision_revised_in_later_turns_keeps_only_the_final_answer() {
        let mut tracker = NormTracker::new();
        tracker.ingest("s", &window(&[], &[ASK]));
        tracker.ingest("s", &window(&[("m1", "选 A")], &["好的，按 A 做"]));
        // The user revisits the decision before anything is carried out.
        tracker.ingest(
            "s",
            &window(&[("m2", "还是选 B 吧，A 的迁移成本太高")], &[]),
        );
        let settled = tracker.release("s");
        assert_eq!(settled.len(), 1);
        assert_eq!(settled[0].quote, "还是选 B 吧，A 的迁移成本太高");
        assert_eq!(settled[0].flips, 1);
        assert_eq!(settled[0].message_ids, ["m1", "m2"]);
        assert_eq!(tracker.held("s"), 0);
        tracker.forget("s");
        assert!(tracker.release("s").is_empty());
    }

    #[test]
    fn five_review_items_become_five_decisions() {
        let mut tracker = NormTracker::new();
        let review = "复盘后有 5 项需要你拍板：\n1. 是否冻结旧记忆索引\n2. 提炼走自动还是人工\n3. 观察池保留几天\n4. 审计流要不要\n5. 摘要是否定时发";
        assert!(tracker.ingest("s", &window(&[], &[review])).is_empty());
        let answer = "1. 不冻结\n2. 能自动就自动\n3. 14 天\n4. 要\n5. 都要";
        tracker.ingest("s", &window(&[("m1", answer)], &[]));
        let settled = tracker.release("s");
        assert_eq!(settled.len(), 5, "{settled:?}");
        assert_eq!(settled[1].context, "提炼走自动还是人工");
        assert_eq!(settled[1].quote, "能自动就自动");
        assert!(settled.iter().all(|s| s.topic_key.contains('#')));
    }

    #[test]
    fn question_tools_are_decisions_and_their_options_are_kept_as_context() {
        let mut tracker = NormTracker::new();
        let ask = r#"{"questions":[{"header":"方案","question":"记忆分流采用哪个方案？","options":[{"label":"方案 A"},{"label":"方案 B"}]}]}"#;
        tracker.ingest(
            "s",
            &Window {
                questions: vec![question("AskUserQuestion", ask)],
                ..window(&[], &[])
            },
        );
        tracker.ingest("s", &window(&[("m1", "方案 B，可以自动就自动")], &[]));
        let settled = tracker.release("s");
        assert_eq!(settled.len(), 1);
        assert_eq!(
            settled[0].context,
            "记忆分流采用哪个方案？（方案 A / 方案 B）"
        );
        assert_eq!(settled[0].quote, "方案 B，可以自动就自动");
    }

    #[test]
    fn approvals_notices_and_trivial_confirmations_produce_no_memory() {
        let mut tracker = NormTracker::new();
        // Approving a memory proposal through the review tool.
        let review = Window {
            review_action: true,
            ..window(&[("m1", "approve")], &["已通过记忆提案"])
        };
        assert!(tracker.ingest("s", &review).is_empty());
        // A memory-review question answered in plain text.
        tracker.ingest(
            "s",
            &window(&[], &["记忆提案「推送走 github 远端」是否通过审核？"]),
        );
        assert!(tracker
            .ingest("s", &window(&[("m2", "通过，入库")], &[]))
            .is_empty());
        // "Shall I continue?" and task notices settle nothing.
        tracker.ingest(
            "s",
            &window(&[], &["修复完成。是否需要我继续处理下一个问题？"]),
        );
        assert!(tracker
            .ingest("s", &window(&[("m3", "继续")], &[]))
            .is_empty());
        let notice = Window {
            ..window(
                &[(
                    "m4",
                    "Kode session message abc from local-1: 用户决定以后都走方案 B",
                )],
                &[],
            )
        };
        assert!(tracker.ingest("s", &notice).is_empty());
        // Leaving the choice to the agent is not a decision.
        tracker.ingest("s", &window(&[], &[ASK]));
        assert!(tracker
            .ingest("s", &window(&[("m5", "你来决定吧")], &[]))
            .is_empty());
        assert_eq!(tracker.held("s"), 0);
        assert!(tracker.release("s").is_empty());
    }

    #[test]
    fn a_rule_restated_while_the_subject_is_open_replaces_the_earlier_wording() {
        let mut tracker = NormTracker::new();
        tracker.ingest("s", &window(&[("m1", "以后都从 github 远端推送代码")], &[]));
        let settled = tracker.ingest(
            "s",
            &window(
                &[("m2", "以后都从 github 远端推送代码，不要再推 origin")],
                &["明白"],
            ),
        );
        assert!(settled.is_empty());
        assert_eq!(tracker.held("s"), 1);
        let settled = tracker.release("s");
        assert_eq!(settled.len(), 1);
        assert_eq!(settled[0].trigger, Trigger::ExplicitNorm);
        assert_eq!(
            settled[0].quote,
            "以后都从 github 远端推送代码，不要再推 origin"
        );
        assert_eq!(settled[0].flips, 1);
        assert_eq!(settled[0].message_ids, ["m1", "m2"]);
    }

    #[test]
    fn moving_to_another_subject_settles_the_earlier_rule() {
        let mut tracker = NormTracker::new();
        tracker.ingest("s", &window(&[("m1", "记住：发布说明一律用英文写")], &[]));
        let settled = tracker.ingest(
            "s",
            &window(&[("m2", "现在帮我把登录页的按钮改成蓝色")], &[]),
        );
        assert_eq!(settled.len(), 1);
        assert_eq!(settled[0].trigger, Trigger::ExplicitNorm);
        assert_eq!(tracker.held("s"), 0);
    }

    #[test]
    fn a_correction_records_the_agent_choice_it_overrules() {
        let mut tracker = NormTracker::new();
        tracker.ingest(
            "s",
            &window(
                &[("m1", "帮我把提交推上去")],
                &["已用 marxwang 作为 author 提交并推送到 origin"],
            ),
        );
        let settled = tracker.release("s");
        assert!(settled.is_empty());
        tracker.ingest(
            "s",
            &window(&[("m2", "不要用 marxwang 作 author，统一用 gnoxia")], &[]),
        );
        let settled = tracker.release("s");
        assert_eq!(settled.len(), 1);
        assert_eq!(settled[0].trigger, Trigger::Correction);
        assert!(settled[0].context.contains("marxwang"));
        let composed = compose(&settled[0]);
        assert!(composed.body.starts_with("**Rule:**\n不要用 marxwang 作 author，统一用 gnoxia\n\n**Why:**\n用户纠正了此前做法「"), "{}", composed.body);
        assert!(composed
            .body
            .contains("\n\n**How:**\n按用户纠正后的做法执行，不再采用「"));
        assert!(!composed.body.contains("**决策：**") && !composed.body.contains("**How to apply:**"));
        assert_eq!(composed.kind, Kind::Invariant);
        let standalone = compose(&Slot {
            trigger: Trigger::Correction,
            topic_key: "author".into(),
            quote: "不要用 marxwang 作 author，统一用 gnoxia".into(),
            context: String::new(),
            message_ids: vec!["m3".into()],
            flips: 0,
        });
        assert_eq!(
            standalone.body,
            "**Rule:**\n不要用 marxwang 作 author，统一用 gnoxia\n\n**Why:**\n按用户纠正后的做法执行。"
        );
        let signal = signal(&settled[0]);
        assert_eq!(signal.trigger, Trigger::Correction);
        assert_eq!(signal.quote.as_deref(), Some(settled[0].quote.as_str()));
    }

    #[test]
    fn status_broadcasts_pings_and_task_requests_do_not_auto_commit() {
        // One-off UI bug-fix request mentioning "默认就是" must not become a global norm.
        assert_eq!(
            classify("你优化下PA的输入框体验，保持跟dsh这里一样，输入法回车我就直接发送了，这个效果不对，需要输入法出来的时候回车只是把提示内容放到输入框里面，而不是把输入框直接发出去。还有换行。还有模型的effort等级这些，默认就是fullaccess"),
            None
        );
        // Strong explicit norm cue still commits even if it mentions fixing/default.
        assert_eq!(
            classify("记住：默认就是 fullaccess，以后新建会话不要改回 default").map(|(t, _)| t),
            Some(Trigger::ExplicitNorm)
        );
        // PR status broadcast mentioning POLICY words without real choices does not arm pending.
        let mut tracker = NormTracker::new();
        tracker.ingest(
            "s",
            &window(
                &[],
                &["#359（919aceec）已经 MERGEABLE / CLEAN 且 3 项检查全绿，我直接派了 MR-Merge PR359 立即 squash 合入并发布正式版 v0.3.1，确认收到。"],
            ),
        );
        tracker.ingest("s", &window(&[("m1", "进展")], &[]));
        assert!(tracker.release("s").is_empty());
        // Even after a genuine decision prompt, status pings and questions back are ignored,
        // and unanswered pending questions do not survive release().
        tracker.ingest("s", &window(&[], &[ASK]));
        tracker.ingest("s", &window(&[("m2", "进展")], &[]));
        assert!(tracker.release("s").is_empty());
        tracker.ingest("s", &window(&[], &[ASK]));
        assert!(tracker.release("s").is_empty());
        tracker.ingest("s", &window(&[("m3", "选方案 B，更稳妥")], &[]));
        assert!(tracker.release("s").is_empty());
        // Multi-item diagnostic prompt with an unrelated description does not become a decision.
        tracker.ingest(
            "s",
            &window(
                &[],
                &["请确认以下两项：\n1. 图 1：选择器显示 Codex 报错\n2. 图 2：提示未登录"],
            ),
        );
        tracker.ingest(
            "s",
            &window(&[("m4", "上面两个一个是切换codebuddy报错，切换cursor报错")], &[]),
        );
        assert!(tracker.release("s").is_empty());
    }
}
