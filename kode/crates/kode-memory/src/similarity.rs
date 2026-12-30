//! Duplicate detection compares rules, not rank, age or feedback. The same
//! rule may be written in Chinese in a project scope and in English in the
//! shared pool, so compare three views and keep the strongest agreement:
//! character bigrams, tokens of the same language, and language-independent
//! engineering concepts. FTS5/BM25 only chooses the candidates that reach here.
use std::collections::HashSet;

/// Fewer tokens than this cannot support a token-level judgement.
const MIN_TOKENS: usize = 4;
/// Stopwords and inflections carry grammar, not meaning.
const STOPWORDS: &[&str] = &[
    "and", "or", "the", "how", "why", "to", "is", "are", "was", "were", "for", "with", "that",
    "this", "from", "into", "about", "please", "what", "when", "where", "does", "did", "can",
    "could", "should", "would", "have", "has", "had", "not", "but", "you", "your", "our", "its",
    "in", "on", "at", "by", "of", "a", "an", "it", "as", "be", "do", "if", "then", "than", "also",
    "must", "never", "always", "before", "after", "when", "until", "which", "who", "whom",
];
/// Engineering concepts with their Chinese and English names. Every member of
/// a group compares equal to the first member, so "工作树" and "worktree" are one
/// concept. Never add a generic word to a narrow group.
const CONCEPTS: &[&[&str]] = &[
    &["push", "推送"],
    &["pull", "拉取"],
    &["branch", "分支"],
    &["merge", "合并"],
    &["commit", "提交"],
    &["remote", "远端"],
    &["repo", "repository", "仓库"],
    &["worktree", "工作树"],
    &["local", "本地"],
    &["test", "测试"],
    &["regression", "回归"],
    &["build", "构建", "打包", "出包", "compile"],
    &["config", "配置", "settings"],
    &["release", "发布"],
    &["deploy", "部署"],
    &["install", "安装"],
    &["upgrade", "升级"],
    &["restart", "重启"],
    &["startup", "启动", "bootstrap"],
    &["revert", "rollback", "回滚", "撤销"],
    &["retry", "重试"],
    &["timeout", "超时"],
    &["cache", "缓存"],
    &["queue", "队列"],
    &["lock", "锁"],
    &["log", "日志"],
    &["crash", "崩溃"],
    &["failure", "fail", "失败"],
    &["error", "报错", "错误"],
    &["permission", "权限"],
    &["credential", "凭据"],
    &["certificate", "证书"],
    &["approval", "approve", "审批", "免审"],
    &["review", "审核"],
    &["automatic", "auto", "自动"],
    &["manual", "手动"],
    &["default", "默认"],
    &["disable", "禁用"],
    &["enable", "启用"],
    &["delete", "remove", "删除"],
    &["add", "新增"],
    &["change", "modify", "修改"],
    &["rename", "重命名"],
    &["session", "会话"],
    &["memory", "记忆"],
    &["recall", "召回"],
    &["search", "检索", "搜索"],
    &["auth", "鉴权", "认证"],
    &["index", "索引"],
    &["sync", "同步"],
    &["hook", "钩子"],
    &["snapshot", "快照"],
    &["dedup", "去重"],
    &["migrate", "迁移"],
    &["scope", "作用域"],
    &["backend", "后端"],
    &["frontend", "前端"],
    &["terminal", "终端"],
    &["window", "窗口"],
    &["device", "设备"],
    &["mobile", "手机"],
    &["desktop", "桌面"],
    &["plugin", "插件"],
    &["extension", "扩展"],
    &["skill", "技能"],
    &["bot", "机器人"],
    &["partner", "伙伴"],
    &["message", "消息"],
    &["notification", "通知"],
    &["digest", "summary", "摘要"],
    &["proposal", "提案"],
    &["convention", "rule", "规范"],
    &["preference", "偏好"],
    &["decision", "决策", "拍板"],
    &["experience", "经验"],
    &["workflow", "流程"],
    &["process", "进程"],
    &["step", "步骤"],
    &["tool", "工具"],
    &["command", "命令"],
    &["script", "脚本"],
    &["argument", "parameter", "参数"],
    &["environment", "环境"],
    &["variable", "变量"],
    &["port", "端口"],
    &["service", "服务"],
    &["thread", "线程"],
    &["performance", "性能"],
    &["wait", "等待"],
    &["skip", "跳过"],
    &["ignore", "忽略"],
    &["user", "用户"],
    &["project", "项目"],
    &["document", "docs", "文档"],
    &["string", "字符串"],
    &["path", "路径"],
    &["file", "文件"],
    &["directory", "folder", "目录"],
    &["version", "版本"],
    &["tag", "标签"],
    &["title", "标题"],
    &["network", "网络"],
    &["connection", "连接"],
    &["request", "请求"],
    &["response", "响应"],
    &["status", "状态"],
    &["graph", "图谱"],
];

fn is_han(c: char) -> bool {
    matches!(c as u32, 0x3400..=0x9FFF | 0xF900..=0xFAFF | 0x20000..=0x323AF)
}

/// Drop common English inflections: tests → test, pushing → push, locally → local.
fn stem(word: &str) -> String {
    for (suffix, minimum) in [
        ("ingly", 5),
        ("edly", 5),
        ("ing", 4),
        ("ies", 4),
        ("ied", 4),
    ] {
        if word.len() > minimum && word.ends_with(suffix) {
            let mut stem = word[..word.len() - suffix.len()].to_owned();
            if suffix == "ies" || suffix == "ied" {
                stem.push('y');
            }
            return stem;
        }
    }
    // "status", "class" and "this" are whole words, not plurals.
    let plural = word.ends_with('s')
        && !["ss", "us", "is", "as"]
            .iter()
            .any(|suffix| word.ends_with(suffix))
        && !canonical(word).is_some_and(|concept| concept == word);
    // Past tenses such as "merged" and "fixed" are left alone: stripping "ed"
    // would turn "merged" into something that no longer meets "merge".
    for (suffix, minimum) in [("ly", 5), ("es", 5)] {
        if word.len() > minimum && word.ends_with(suffix) {
            return word[..word.len() - suffix.len()].to_owned();
        }
    }
    if plural && word.len() > 4 {
        return word[..word.len() - 1].to_owned();
    }
    word.to_owned()
}

fn canonical(word: &str) -> Option<&'static str> {
    CONCEPTS
        .iter()
        .find(|group| group.contains(&word))
        .map(|group| group[0])
}

/// Significant tokens of one text.
#[derive(Default)]
pub(crate) struct Tokens {
    /// Words and Han bigrams in the language the text is written in.
    local: HashSet<String>,
    local_ordered: Vec<String>,
    /// Language-independent engineering concepts, both translated and native.
    concepts: HashSet<String>,
    concepts_ordered: Vec<String>,
    han: usize,
    other: usize,
}

impl Tokens {
    fn add_concept(&mut self, concept: &str) {
        if self.concepts.insert(concept.to_owned()) {
            self.concepts_ordered.push(concept.to_owned());
        }
    }

    pub(crate) fn parse(text: &str) -> Self {
        let mut tokens = Self::default();
        let mut word = String::new();
        let mut run: Vec<char> = Vec::new();
        let add_word = |word: &mut String, tokens: &mut Self| {
            let word = std::mem::take(word);
            if word.len() < 2 || word.bytes().all(|b| b.is_ascii_digit()) {
                return;
            }
            if let Some(concept) = canonical(&word) {
                tokens.add_concept(concept);
            }
            let word = stem(&word);
            if STOPWORDS.contains(&word.as_str()) {
                return;
            }
            if let Some(concept) = canonical(&word) {
                tokens.add_concept(concept);
            }
            if tokens.local.insert(word.clone()) {
                tokens.local_ordered.push(word);
            }
        };
        let add_run = |run: &mut Vec<char>, tokens: &mut Self| {
            let run = std::mem::take(run);
            if run.is_empty() {
                return;
            }
            // Longer names participate at their start position, not in dictionary order.
            let mut longer = Vec::new();
            for group in CONCEPTS {
                for name in group
                    .iter()
                    .filter(|name| name.chars().count() > 2 && name.chars().all(is_han))
                {
                    let chars: Vec<_> = name.chars().collect();
                    if let Some(start) = run.windows(chars.len()).position(|part| part == chars) {
                        longer.push((start, group[0]));
                    }
                }
            }
            for (index, pair) in run.windows(2).enumerate() {
                for &(_, concept) in longer.iter().filter(|(start, _)| *start == index) {
                    tokens.add_concept(concept);
                }
                let pair: String = pair.iter().collect();
                if let Some(concept) = canonical(&pair) {
                    tokens.add_concept(concept);
                }
                if STOPWORDS.contains(&pair.as_str()) || matches!(pair.as_str(), "为何" | "有什")
                {
                    continue;
                }
                if tokens.local.insert(pair.clone()) {
                    tokens.local_ordered.push(pair);
                }
            }
        };
        for c in text.chars() {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '\'' {
                add_run(&mut run, &mut tokens);
                if c.is_ascii_alphanumeric() {
                    word.push(c.to_ascii_lowercase());
                    tokens.other += 1;
                }
            } else if is_han(c) {
                add_word(&mut word, &mut tokens);
                run.push(c);
                tokens.han += 1;
            } else {
                add_word(&mut word, &mut tokens);
                add_run(&mut run, &mut tokens);
            }
        }
        add_word(&mut word, &mut tokens);
        add_run(&mut run, &mut tokens);
        tokens
    }

    /// Texts in different scripts share no bigrams, so only concepts can connect them.
    fn cross_language(&self, other: &Tokens) -> bool {
        let han = |tokens: &Tokens| tokens.han > tokens.other;
        (han(self) != han(other)) && self.concepts.len() >= 2 && other.concepts.len() >= 2
    }

    fn token_dice(&self, other: &Tokens) -> f32 {
        // Concepts are sparse: two shared engineering terms already connect
        // two texts, while same-language tokens need more to be meaningful.
        let (cross, a, b) = if self.cross_language(other) {
            (true, &self.concepts, &other.concepts)
        } else {
            (false, &self.local, &other.local)
        };
        let minimum = if cross { 2 } else { MIN_TOKENS };
        if a.len().min(b.len()) < minimum {
            return 0.;
        }
        2.0 * a.intersection(b).count() as f32 / (a.len() + b.len()) as f32
    }
}

fn pairs(s: &str) -> HashSet<(char, char)> {
    s.chars().zip(s.chars().skip(1)).collect()
}

/// Sørensen–Dice on distinct character bigrams. Ranking bonuses must not turn
/// a popular but unrelated rule into a duplicate. Short rules require exact matches.
pub(crate) fn bigram_dice(a: &str, b: &str) -> f32 {
    let x = pairs(a);
    let y = pairs(b);
    if x.len().min(y.len()) < 8 {
        return 0.;
    }
    2. * x.intersection(&y).count() as f32 / (x.len() + y.len()) as f32
}

/// The three views of how much two normalized bodies agree.
#[derive(Clone, Copy, Debug)]
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) struct Similarity {
    pub bigram: f32,
    pub token: f32,
    pub hybrid: f32,
}

pub(crate) fn similarity(a: &str, b: &str) -> Similarity {
    let bigram = bigram_dice(a, b);
    let token = Tokens::parse(a).token_dice(&Tokens::parse(b));
    let hybrid = bigram.max(token);
    Similarity {
        bigram,
        token,
        hybrid,
    }
}

/// English names of the engineering concepts in `text`, so a search for a
/// Chinese rule can also reach the English note that states it.
pub(crate) fn concept_words(text: &str) -> Vec<String> {
    let mut words: Vec<String> = Vec::new();
    for concept in Tokens::parse(text).concepts_ordered {
        if concept.is_ascii() && !words.contains(&concept) && words.len() < 12 {
            words.push(concept);
        }
    }
    words
}

/// How much of the shorter `needle` reappears in `haystack`. Used where one
/// side is a short index line and Dice would punish the length difference.
pub(crate) fn coverage(needle: &str, haystack: &str) -> f32 {
    let needle_tokens = Tokens::parse(needle);
    let haystack_tokens = Tokens::parse(haystack);
    let (a, b) = if needle_tokens.cross_language(&haystack_tokens) {
        (&needle_tokens.concepts, &haystack_tokens.concepts)
    } else {
        (&needle_tokens.local, &haystack_tokens.local)
    };
    if a.is_empty() {
        return 0.;
    }
    a.intersection(b).count() as f32 / a.len() as f32
}

/// Significant tokens of a text in order of appearance: engineering concepts
/// by their English name, other words, then Han bigrams.
pub(crate) fn subject_tokens(text: &str) -> Vec<String> {
    let tokens = Tokens::parse(text);
    let mut out: Vec<String> = Vec::new();
    for token in tokens
        .concepts_ordered
        .iter()
        .filter(|c| c.is_ascii())
        .chain(tokens.local_ordered.iter())
    {
        if !out.contains(token) && out.len() < 12 {
            out.push(token.clone());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordered_unique_subjects() {
        assert_eq!(subject_tokens("zebra panda zebra"), ["zebra", "panda"]);
        assert_eq!(concept_words("工作树提交工作树"), ["worktree", "commit"]);
        let words = concept_words("commit branch commit");
        assert_eq!(words, ["commit", "branch"]);
    }

    fn hybrid(a: &str, b: &str) -> f32 {
        similarity(a, b).hybrid
    }

    #[test]
    fn same_language_paraphrase_keeps_the_bigram_judgement() {
        let a = "PtyHost::kill 必须用 clone_killer 拿独立 kill 句柄";
        assert!(hybrid(a, "PtyHost::kill 必须用 clone_killer 拿独立 kill 句柄") >= 0.99);
        assert!(hybrid(a, "GUI 用 tauri::ipc::Channel 传字节,不要走 emit") < 0.2);
        // Unrelated rules that only share structural words stay distinct.
        let i18n = "apps/mobile (Flutter) 任何新增/修改的 UI 文案都必须走 AppLocalizations + intl_zh.arb / intl_en.arb 双语同步,禁止硬编码中文或英文。";
        let clang = "客户端 C++ 项目必须通过 palm-device-sync-rules 同步 .clang-format / .clang-tidy,禁止本地手改。";
        assert!(hybrid(i18n, clang) < 0.45, "{:?}", similarity(i18n, clang));
        assert!(hybrid("测试前必须先构建", "测试失败时不要重试构建") < 0.45);
    }

    #[test]
    fn translated_rules_compare_equal_across_scopes() {
        let zh = "推送分支前必须先在本地跑测试";
        let en = "Run the tests locally before pushing the branch.";
        let score = similarity(zh, en);
        assert!(score.bigram < 0.1, "different scripts share no bigrams");
        assert!(score.token >= 0.75, "translation is one rule: {score:?}");
        assert_eq!(score.hybrid, score.token);
        // A shared subject with a different rule lands in the uncertain band.
        let other = "Run the tests in a new worktree before committing.";
        let gray = similarity(zh, other).hybrid;
        assert!((0.2..0.75).contains(&gray), "{gray}");
        assert!(similarity("新建工作树后必须先跑测试再提交", other).token >= 0.45);
    }

    #[test]
    fn english_inflections_and_plural_names_are_one_concept() {
        for (word, expected) in [
            ("tests", "test"),
            ("pushing", "push"),
            ("locally", "local"),
            ("studies", "study"),
            ("branches", "branch"),
            ("merged", "merged"),
            ("class", "class"),
            ("ses", "ses"),
        ] {
            assert_eq!(stem(word), expected, "{word}");
        }
        assert_eq!(canonical("工作树"), Some("worktree"));
        assert_eq!(canonical("settings"), Some("config"));
        assert_eq!(canonical("keyboard"), None);
        let tokens = Tokens::parse("工作树 worktree 测试");
        assert!(tokens.concepts.contains("worktree") && tokens.concepts.contains("test"));
    }
}
