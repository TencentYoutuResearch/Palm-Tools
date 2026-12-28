//! Local, bounded lexical retrieval. FTS5 trigrams cover identifiers and Chinese
//! phrases. A literal scan handles terms shorter than SQLite's tokenizer accepts.
//! Keep candidate selection separate from logging, deduplication and actual use.

use super::{now_secs, snippet_of, MemoryStore, SearchHit, SearchOpts, PA_MIRROR_EXCLUSION, STAGED_RANK_FACTOR};
use anyhow::Result;
use rusqlite::{params_from_iter, types::Value, Row};
use std::collections::HashSet;

// A pasted log / proposal must not expand into an unbounded MATCH expression.
const MAX_TERMS: usize = 48;
const MAX_SHORT: usize = 12;
const MAX_EXPANSIONS: usize = 24;
const MAX_QUERY_CHARS: usize = 1024;
// Cap overlapping trigrams in long questions.
const MAX_TERM_WEIGHT: usize = 12;

#[derive(Clone, Copy)]
enum PassKind<'a> {
    PrimaryFts,
    ShortScan(&'a [String]),
    ExpansionFts { min_matches: usize },
    ExpansionScan,
}

fn whole_word(text: &str, term: &str) -> bool {
    text.match_indices(term).any(|(i, _)| {
        !text[..i].ends_with(|c: char| c.is_ascii_alphanumeric())
            && !text[i + term.len()..].starts_with(|c: char| c.is_ascii_alphanumeric())
    })
}

/// Keep path boosts and automatic applicability on the same workspace-relative
/// path. Interpret both separator styles regardless of the host operating system.
pub(crate) fn normalize_project_path(path: &str) -> Option<String> {
    let path = path.trim();
    if path.starts_with(['/', '\\']) || path.chars().any(char::is_control) {
        return None;
    }
    let mut relative = String::with_capacity(path.len());
    for part in path.split(['/', '\\']) {
        match part {
            "" | "." => continue,
            ".." => return None,
            _ if relative.is_empty() && (part == "~" || part.contains(':')) => return None,
            _ => {}
        }
        if !relative.is_empty() {
            relative.push('/');
        }
        relative.push_str(part);
    }
    (!relative.is_empty()).then_some(relative)
}

/// Bidirectional Chinese/English engineering aliases. New rows can be added
/// without touching the scoring code; never map a generic word to a narrow one.
const SYNONYMS: &[&[&str]] = &[
    &["召回", "recall", "检索", "search"],
    &["热启动", "启动快照", "冷启动", "startup", "bootstrap"],
    &["鉴权", "认证", "auth", "authentication", "authorization"],
    &["工作树", "worktree", "worktrees"],
    &["记忆", "memory", "mem"],
    &["零命中", "无命中", "zero hit", "no hit"],
    &["打包", "构建", "出包", "build", "package", "compile"],
    &["配置", "config", "settings"],
    &["会话", "session"],
    &["路径", "path"],
    &["回归", "regression", "测试", "test", "tests"],
    &["索引", "index", "fts"],
    &["同步", "sync"],
    &["钩子", "hook", "hooks", "守门员"],
    &["快照", "snapshot"],
    &["去重", "deduplicate", "dedup"],
    &["迁移", "migrate", "migration"],
    &["隔离", "isolation", "scope", "作用域"],
    &["后端", "backend"],
    &["终端", "terminal"],
    &["推送", "push", "inject"],
];

const STOPWORDS: &[&str] = &[
    "and", "or", "the", "how", "why", "to", "is", "are", "was", "were", "for", "with", "that",
    "this", "from", "into", "about", "please", "what", "when", "where", "does", "did", "can",
    "could", "should", "would", "have", "has", "had", "not", "but", "you", "your", "our", "its",
    "in", "on", "at", "by", "of", "a", "an", "it", "as", "be", "帮我", "请问", "一下", "这个",
    "那个", "我们", "能否", "可否", "以及", "并且", "怎么", "如何", "什么", "为什", "哪个", "可以",
    "是否", "需要", "在哪", "哪里", "里的", "时候", "不能", "应该",
];

/// Apply before LIMIT. Otherwise a run of expired hits could hide every live result.
pub(super) const ACTIVE_TTL: &str =
    " AND (f.ttl_days IS NULL OR coalesce(f.last_verified_ts, f.created_ts) + f.ttl_days * 86400 > unixepoch())";

#[derive(Default)]
struct Query {
    terms: Vec<String>,
    short: Vec<String>,
    // Adjacent pairs allow for punctuation and omitted words in Chinese.
    pairs: Vec<String>,
    /// Bidirectional aliases / phrase fragments: widen FTS recall without
    /// diluting lexical coverage or letting a generic alias dominate ranking.
    expansions: Vec<String>,
    // Two-character translations cannot go through FTS5's trigram tokenizer.
    short_expansions: Vec<String>,
}

fn is_han(c: char) -> bool {
    matches!(c as u32, 0x3400..=0x9FFF | 0xF900..=0xFAFF | 0x20000..=0x323AF)
}

fn push_unique(list: &mut Vec<String>, term: String, limit: usize) {
    if list.len() < limit && !list.contains(&term) {
        list.push(term);
    }
}

// Keep the start of the request and leave room for the actual question after
// a pasted preamble. Apply the limit after deduplication, before building SQL.
fn retain_edges(items: &mut Vec<String>, limit: usize) {
    if items.len() > limit {
        let head = limit / 3;
        items.drain(head..items.len() - (limit - head));
    }
}

// Prefer full identifiers or known dictionary terms, but reserve some slots
// for other phrases when both pools overflow.
fn retain_priority(
    items: &mut Vec<String>,
    limit: usize,
    reserve: usize,
    important: impl Fn(&str) -> bool,
) {
    if items.len() <= limit {
        return;
    }
    let (mut priority, mut rest): (Vec<_>, Vec<_>) = std::mem::take(items)
        .into_iter()
        .partition(|t| important(t));
    retain_edges(&mut priority, limit - rest.len().min(reserve));
    retain_edges(&mut rest, limit - priority.len());
    priority.extend(rest);
    *items = priority;
}

impl Query {
    fn parse(raw: &str) -> Self {
        let mut q = Self::default();
        let raw = raw.trim();
        if raw.is_empty() {
            return q;
        }
        if raw.chars().take(3).count() < 3 {
            q.short.push(raw.to_lowercase());
            q.expand(raw);
            return q;
        }

        // Split very large logs at a token boundary between the two samples.
        let half = MAX_QUERY_CHARS / 2;
        let (head, tail) = match (
            raw.char_indices().nth(half),
            raw.char_indices().rev().nth(half - 1),
        ) {
            (Some((a, _)), Some((b, _))) if a < b => (&raw[..a], &raw[b..]),
            _ => (raw, ""),
        };
        let mut token = String::new();
        let mut han = false;
        // "xterm切换窗口" needs a boundary even though all characters are alphanumeric.
        for c in head.chars().chain([' ']).chain(tail.chars()).chain([' ']) {
            if !token.is_empty() && (!c.is_alphanumeric() || han != is_han(c)) {
                q.add_token(&token, han);
                token.clear();
            }
            if c.is_alphanumeric() {
                han = is_han(c);
                token.push(c);
            }
        }
        // Each list is bounded by the input character limit. Deduplicate in
        // insertion order before allocating the much smaller SQL term budgets.
        for list in [&mut q.terms, &mut q.short, &mut q.pairs] {
            let mut seen = HashSet::new();
            list.retain(|term| seen.insert(term.clone()));
        }
        retain_priority(&mut q.terms, MAX_TERMS, MAX_TERMS / 3, str::is_ascii);
        retain_edges(&mut q.short, MAX_SHORT);
        retain_priority(&mut q.pairs, MAX_SHORT, MAX_SHORT / 2, |p| {
            SYNONYMS.iter().any(|group| group.contains(&p))
        });
        q.expand(raw);
        q
    }

    fn expand(&mut self, raw: &str) {
        // Bidirectional Chinese/English engineering aliases.
        for seed in self.terms.iter().chain(&self.short).chain(&self.pairs) {
            for group in SYNONYMS {
                if group.contains(&seed.as_str()) {
                    for alias in *group {
                        if *alias == seed {
                            continue;
                        }
                        if alias.chars().count() >= 3 {
                            push_unique(&mut self.expansions, alias.to_lowercase(), MAX_EXPANSIONS);
                        } else if seed.is_ascii() && seed.eq_ignore_ascii_case(raw) {
                            // Only a standalone dictionary word may trigger
                            // a short translation. "UnknownDB config" must
                            // not fall back to an unrelated scan for 配置.
                            push_unique(&mut self.short_expansions, alias.to_string(), MAX_SHORT);
                        }
                    }
                }
            }
        }
        // Phrase fragments bridge words omitted in the middle of a long question.
        let words: Vec<&str> = self
            .terms
            .iter()
            .filter(|term| term.is_ascii() && term.chars().all(|c| c.is_ascii_alphanumeric()))
            .map(String::as_str)
            .collect();
        for pair in words.windows(2) {
            push_unique(
                &mut self.expansions,
                format!("{} {}", pair[0], pair[1]),
                MAX_EXPANSIONS,
            );
        }
    }

    fn add_token(&mut self, token: &str, han: bool) {
        // "死锁怎么办" still has just one useful pair. Do not let question
        // suffixes produce multiple spurious pairs or weaken the useful one.
        let token = ["怎么办", "怎么解决", "怎么处理", "在哪里"]
            .into_iter()
            .find_map(|suffix| token.strip_suffix(suffix))
            .unwrap_or(token);
        let term = token.to_lowercase();
        let len = term.chars().count();
        if len < 2 || STOPWORDS.contains(&term.as_str()) {
            return;
        }
        if len == 2 {
            if !filler(&term) {
                self.short.push(term);
            }
            return;
        }
        self.terms.push(term);
        if han {
            let chars: Vec<_> = token.chars().collect();
            for window in chars.windows(3) {
                self.terms.push(window.iter().collect());
            }
            for window in chars.windows(2) {
                let pair: String = window.iter().collect();
                if !filler(&pair) {
                    self.pairs.push(pair);
                }
            }
        }
    }
}

fn filler(pair: &str) -> bool {
    STOPWORDS.contains(&pair) || matches!(pair, "为何" | "有什")
}

// Bound both the cache and the input to the glob compiler. Legacy vault
// contents may have bypassed today's proposal validation.
pub(super) fn checked_glob(raw: &str) -> Result<globset::Glob> {
    anyhow::ensure!(raw.len() <= 512, "path pattern too long");
    let mut group = false;
    let mut class = false;
    for ch in raw.chars() {
        match ch {
            '[' => class = true,
            ']' => class = false,
            '{' if !class => {
                anyhow::ensure!(!group, "nested glob alternatives are not supported");
                group = true;
            }
            '}' if !class => group = false,
            _ => {}
        }
    }
    Ok(globset::Glob::new(raw)?)
}

pub(super) fn path_matches(pattern: &str, path: &str) -> bool {
    use std::{
        collections::HashMap,
        sync::{Arc, LazyLock, Mutex},
    };
    type Cache = Mutex<HashMap<String, Arc<globset::GlobMatcher>>>;
    static CACHE: LazyLock<Cache> = LazyLock::new(|| Mutex::new(HashMap::new()));
    let key = pattern.replace('\\', "/");
    let cached = CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .cloned();
    if let Some(matcher) = cached {
        return matcher.is_match(path);
    }
    let Ok(glob) = checked_glob(&key) else {
        return false;
    };
    let matcher = Arc::new(glob.compile_matcher());
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= 128 {
        cache.clear();
    }
    cache.insert(key, matcher.clone());
    drop(cache);
    matcher.is_match(path)
}

impl PassKind<'_> {
    fn lexical_params(self) -> (f32, f32) {
        match self {
            Self::ShortScan(_) => (0.46, 2.0),
            Self::PrimaryFts => (0.46, 3.0),
            Self::ExpansionFts { .. } => (0.46 * 0.55, 3.0),
            Self::ExpansionScan => (0.46 * 0.55, 2.0),
        }
    }
}

impl MemoryStore {
    pub(crate) fn search_unlogged(&self, opts: &SearchOpts<'_>) -> Result<Vec<SearchHit>> {
        self.retrieve(opts, false)
    }

    pub(crate) fn search_active_unlogged(&self, opts: &SearchOpts<'_>) -> Result<Vec<SearchHit>> {
        self.retrieve(opts, true)
    }

    fn retrieve(&self, opts: &SearchOpts<'_>, active_only: bool) -> Result<Vec<SearchHit>> {
        let mut hits = self.ranked_hits(opts, active_only)?;
        for hit in &mut hits {
            hit.relations = self.relations(&hit.id, 2)?;
        }
        Ok(hits)
    }

    // The owner browser loads the complete visible graph in one separate query.
    pub(super) fn ranked_hits(
        &self,
        opts: &SearchOpts<'_>,
        active_only: bool,
    ) -> Result<Vec<SearchHit>> {
        self.ranked_in_scopes(opts, active_only, None, false)
    }

    pub(super) fn ranked_in_scopes(
        &self,
        opts: &SearchOpts<'_>,
        active_only: bool,
        scopes: Option<&[String]>,
        preload: bool,
    ) -> Result<Vec<SearchHit>> {
        if opts.top_k == 0 || scopes.is_some_and(<[String]>::is_empty) {
            return Ok(Vec::new());
        }
        let query = Query::parse(opts.query);
        let mut hits = Vec::new();
        if !query.terms.is_empty() {
            self.candidates(
                scopes,
                opts,
                &query,
                PassKind::PrimaryFts,
                active_only,
                &mut hits,
            )?;
        }

        let primary_had_hits = !hits.is_empty();
        let mut short = query.short.clone();
        // A miss for a technical name should not turn into unrelated matches
        // for the surrounding words, such as "默认端口" after an unknown product.
        let has_identifier = query.terms.iter().any(|t| t.is_ascii());
        // A short Latin identifier can dominate the FTS candidate window,
        // even when the relevant Chinese terms are split across a sentence.
        // Require a real FTS match in this scope before widening a mixed
        // query, and let rank() reject single-pair coincidences.
        let mixed = has_identifier
            && primary_had_hits
            && query.pairs.len() >= 2
            && !hits.iter().take(opts.top_k).any(|hit| {
                query
                    .terms
                    .iter()
                    .filter(|term| !term.is_ascii())
                    .any(|term| {
                        hit.snippet.contains(term)
                            || hit.title.as_deref().is_some_and(|t| t.contains(term))
                            || hit.tags.iter().any(|t| t.contains(term))
                    })
            });
        if mixed || (!primary_had_hits && !has_identifier) {
            for pair in &query.pairs {
                push_unique(&mut short, pair.clone(), MAX_SHORT);
            }
        }
        if !short.is_empty() {
            self.candidates(
                scopes,
                opts,
                &query,
                PassKind::ShortScan(&short),
                active_only,
                &mut hits,
            )?;
        }

        // For a standalone alias, prefer literal hits and only translate
        // on a miss. Keep expansion evidence separate from literal scoring.
        let single_term = query.terms.len() + query.short.len() == 1 && query.pairs.is_empty();
        let expand = !single_term || hits.is_empty();
        if expand && !query.short_expansions.is_empty() {
            self.candidates(
                scopes,
                opts,
                &query,
                PassKind::ExpansionScan,
                active_only,
                &mut hits,
            )?;
        }
        if expand && !query.expansions.is_empty() {
            let mut known = false;
            let mut unknown = false;
            for term in query.terms.iter().filter(|t| t.is_ascii()) {
                if SYNONYMS.iter().any(|group| group.contains(&term.as_str())) {
                    known = true;
                } else {
                    unknown = true;
                }
            }
            if primary_had_hits || !has_identifier || known {
                let min_matches = if unknown && !primary_had_hits { 2 } else { 1 };
                self.candidates(
                    scopes,
                    opts,
                    &query,
                    PassKind::ExpansionFts { min_matches },
                    active_only,
                    &mut hits,
                )?;
            }
        }

        hits.sort_unstable_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then_with(|| b.created.cmp(&a.created))
                .then_with(|| b.id.cmp(&a.id))
        });
        // A row may match both an identifier and a two-character term.
        let mut seen = HashSet::new();
        hits.retain(|hit| seen.insert(hit.id.clone()));
        // Keep the bounded SQL window until review and path checks have run.
        if !preload {
            hits.truncate(opts.top_k);
        }
        Ok(hits)
    }

    fn candidates(
        &self,
        scopes: Option<&[String]>,
        opts: &SearchOpts<'_>,
        query: &Query,
        pass: PassKind<'_>,
        active_only: bool,
        hits: &mut Vec<SearchHit>,
    ) -> Result<()> {
        let mut sql = String::from(
            "SELECT f.id, f.author, f.scope, f.created, f.created_ts, f.confidence, f.tags,
                    f.body, f.kind, f.subsystem, f.applies_to, f.recall_clicked_count_30d,
                    f.title, f.recall_count_30d, f.review_mode, ",
        );
        let mut args: Vec<Value> = Vec::new();
        let short = match pass {
            PassKind::ShortScan(terms) => terms,
            PassKind::ExpansionScan => query.short_expansions.as_slice(),
            _ => &[][..],
        };
        if short.is_empty() {
            // Columns: id (unindexed), body, tags, title, applies_to. Quoting
            // keeps tokens literal even for user input such as a SQL keyword.
            let terms = match pass {
                PassKind::ExpansionFts { .. } => &query.expansions,
                _ => &query.terms,
            };
            let expression = terms
                .iter()
                .map(|t| format!("\"{t}\""))
                .collect::<Vec<_>>()
                .join(" OR ");
            args.push(expression.into());
            sql.push_str(
                "bm25(facts_fts, 0, 1, 2, 3, 1.5) AS rank_score
                 FROM facts_fts JOIN facts f ON f.id = facts_fts.id
                 WHERE facts_fts MATCH ?1",
            );
        } else {
            // instr treats % and _ literally. Match fields separately to avoid
            // accidental pairs across boundaries. Order *before* truncation.
            let mut predicates = Vec::new();
            for term in short {
                args.push(term.clone().into());
                let n = args.len();
                predicates.push(format!(
                    "(instr(lower(f.body), ?{n}) > 0 OR instr(lower(f.tags), ?{n}) > 0
                    OR instr(lower(coalesce(f.title, '')), ?{n}) > 0 OR instr(lower(f.applies_to), ?{n}) > 0)"
                ));
            }
            sql.push_str(&format!(
                "-({}) AS rank_score FROM facts f WHERE rank_score < 0",
                predicates.join(" + ")
            ));
        }
        if active_only || !opts.include_deprecated {
            sql.push_str(" AND f.deprecated = 0");
        }
        if !opts.include_staged {
            sql.push_str(" AND f.review_mode <> 'staged'");
        }
        if opts.exclude_pa_mirrors {
            sql.push_str(PA_MIRROR_EXCLUSION);
        }
        if active_only {
            sql.push_str(ACTIVE_TTL);
        }
        if let Some(scope) = opts.scope {
            args.push(scope.to_owned().into());
            sql.push_str(" AND f.scope = ?");
        }
        if let Some(scopes) = scopes {
            // A single parameter keeps the statement cache independent of roster size.
            sql.push_str(" AND f.scope IN (SELECT value FROM json_each(?))");
            args.push(serde_json::to_string(scopes)?.into());
        }
        if !opts.kinds.is_empty() {
            let marks = vec!["?"; opts.kinds.len()].join(",");
            sql.push_str(&format!(" AND f.kind IN ({marks})"));
            args.extend(
                opts.kinds
                    .iter()
                    .map(|k| Value::Text(k.as_str().to_owned())),
            );
        }
        if let Some(sub) = opts.subsystem {
            args.push(sub.to_owned().into());
            sql.push_str(" AND f.subsystem = ?");
        }

        let current = scopes.and_then(|domain| {
            domain
                .iter()
                .take_while(|s| !s.starts_with("bot:"))
                .find(|s| s.starts_with("project:"))
        });
        if scopes.is_some() {
            // Apply scope priority before the bounded candidate window. Keep
            // BM25 in the FTS query and reuse its value in the outer ordering.
            let (scale, saturation) = pass.lexical_params();
            sql = format!(
                "WITH ranked AS MATERIALIZED ({sql})
                SELECT *, CASE WHEN scope=? THEN 0.04 WHEN scope LIKE 'bot:%' THEN 0.03
                    WHEN scope LIKE 'project:%' THEN 0.02 ELSE 0 END AS bonus
                FROM ranked ORDER BY (? * -rank_score / (? - rank_score) + bonus) DESC,
                    confidence DESC, created_ts DESC, id DESC LIMIT ?"
            );
            args.push(current.cloned().map(Value::Text).unwrap_or(Value::Null));
            args.push(Value::Real(scale.into()));
            args.push(Value::Real(saturation.into()));
        } else {
            sql.push_str(
                " ORDER BY rank_score, f.confidence DESC, f.created_ts DESC, f.id DESC LIMIT ?",
            );
        }
        let limit = opts.top_k.saturating_mul(4).clamp(48, 1024);
        args.push((limit as i64).into());
        let mut stmt = self.conn.prepare_cached(&sql)?;
        let now = now_secs() as i64;
        let path = opts.current_path.and_then(normalize_project_path);
        for row in stmt.query_map(params_from_iter(args), |r| {
            let mut hit = query.rank(r, path.as_deref(), now, pass)?;
            if let (Some(_), Some(h)) = (scopes, &mut hit) {
                h.score += r.get::<_, f32>(16)?;
            }
            Ok(hit)
        })? {
            if let Some(hit) = row? {
                hits.push(hit);
            }
        }
        Ok(())
    }
}

impl Query {
    fn coverage(&self, matched: f32) -> f32 {
        // After truncation the retained pairs and trigrams are overlapping
        // samples of the same text. Don't charge for a second full set.
        let pair_weight = self
            .pairs
            .len()
            .min(MAX_TERMS.saturating_sub(self.terms.len()));
        let denominator = self.terms.len().min(MAX_TERM_WEIGHT) + self.short.len() + pair_weight;
        (matched / denominator.max(1) as f32).min(1.0)
    }

    fn rank(
        &self,
        row: &Row<'_>,
        path: Option<&str>,
        now: i64,
        pass: PassKind<'_>,
    ) -> rusqlite::Result<Option<SearchHit>> {
        let tags: Vec<String> = serde_json::from_str(row.get_ref(6)?.as_str()?).unwrap_or_default();
        let body: String = row.get(7)?;
        let title: Option<String> = row.get(12)?;
        let confidence: f32 = row.get(5)?;
        let created: i64 = row.get(4)?;
        let clicked: i64 = row.get(11)?;
        let rank = -row.get::<_, f32>(15)?;
        let staged = row.get_ref(14)?.as_str()? == "staged";

        let patterns: Vec<String> =
            serde_json::from_str(row.get_ref(10)?.as_str()?).unwrap_or_default();
        let path_match = if let Some(path) = path {
            patterns.iter().any(|pattern| path_matches(pattern, path))
        } else {
            false
        };

        // Combine lexical coverage with BM25 using a soft saturation. Review
        // clicks are a small prior. Agent exposure (recall_count) is deliberately
        // display-only so frequently shown results cannot promote themselves.
        let body_lower = body.to_lowercase();
        let title_lower = title.as_deref().unwrap_or_default().to_lowercase();
        let labels = tags.join(" ").to_lowercase();
        let paths = patterns.join(" ").to_lowercase();
        let mut anchor = "";
        let mut matched = 0.0_f32;
        let mut only_match = None;
        let mut metadata = false;
        let mut exp_matches = 0;
        for term in self.terms.iter().chain(&self.short).chain(&self.pairs) {
            let in_body = body_lower.contains(term);
            let in_meta = title_lower.contains(term) || labels.contains(term);
            if in_body && term.len() > anchor.len() {
                anchor = term;
            }
            metadata |= in_meta;
            if in_body || in_meta || paths.contains(term) {
                only_match = (matched == 0.0).then_some(term.as_str());
                matched += 1.0;
            }
        }
        let expansions = match pass {
            PassKind::ExpansionFts { min_matches } => {
                Some((self.expansions.as_slice(), min_matches))
            }
            PassKind::ExpansionScan => Some((self.short_expansions.as_slice(), 1)),
            _ => None,
        };
        if let Some((terms, min_matches)) = expansions {
            for term in terms {
                let matches = |text: &str| {
                    if term.is_ascii() {
                        whole_word(text, term)
                    } else {
                        text.contains(term)
                    }
                };
                let in_body = matches(&body_lower);
                if in_body && term.len() > anchor.len() {
                    anchor = term;
                }
                if in_body || matches(&title_lower) || matches(&labels) || matches(&paths) {
                    exp_matches += 1;
                }
            }
            if exp_matches < min_matches {
                return Ok(None);
            }
            matched += 0.35 * exp_matches as f32;
        }
        // A fact whose declared subsystem is named in the question is a much
        // stronger signal than one incidental matching bigram.
        let subsystem: Option<String> = row.get(9)?;
        let subsystem_hit = subsystem.as_deref().is_some_and(|sub| {
            let sub = sub.to_lowercase();
            self.terms
                .iter()
                .chain(&self.short)
                .chain(&self.pairs)
                .any(|term| !term.is_empty() && (sub.contains(term) || term.contains(&sub)))
        });
        // Reject accidental matches when a longer question shares only one
        // bigram, or one ASCII infix ("tree" in "worktree"). A user searching
        // by a single substring can still intentionally match it.
        if matches!(pass, PassKind::ShortScan(_))
            && matched <= 1.0
            && (self.pairs.len() > 2 || self.terms.iter().any(|t| t.is_ascii()))
            && !self.short.iter().any(|t| Some(t.as_str()) == only_match)
        {
            return Ok(None);
        }
        if matches!(pass, PassKind::PrimaryFts)
            && self.terms.len() > 1
            && only_match.is_some_and(|term| {
                term.is_ascii()
                    && ![&body_lower, &labels, &title_lower, &paths]
                        .iter()
                        .any(|s| whole_word(s, term))
            })
        {
            return Ok(None);
        }
        let (scale, saturation) = pass.lexical_params();
        let lexical = scale * rank / (rank + saturation);
        let coverage = self.coverage(matched);
        let age_days = now.saturating_sub(created).max(0) as f32 / 86400.0;
        let score = lexical
            + 0.22 * coverage
            + 0.06 * f32::from(metadata)
            + 0.10 * f32::from(path_match)
            + 0.04 * f32::from(subsystem_hit)
            + 0.05 * confidence.clamp(0.0, 1.0)
            + 0.03 * ((clicked.max(0) as f32).ln_1p() / 5.0_f32.ln()).min(1.0)
            + 0.04 * 0.5_f32.powf(age_days / 180.0);
        // An observation can be found and confirmed, but loses to reviewed notes.
        let score = if staged {
            score * STAGED_RANK_FACTOR
        } else {
            score
        };

        Ok(Some(SearchHit {
            id: row.get(0)?,
            author: row.get(1)?,
            scope: row.get(2)?,
            created: row.get(3)?,
            confidence,
            tags,
            snippet: snippet_of(&body, anchor, super::MEMORY_SNIPPET_BYTES),
            score,
            kind: row.get(8)?,
            subsystem: row.get(9)?,
            title,
            recall_count: row.get(13)?,
            relations: vec![],
            staged,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{ProposalDetails, ProposeResult, Verdict};
    use crate::{Kind, Scope};
    use tempfile::TempDir;

    #[test]
    fn standalone_dictionary_queries_translate_in_both_directions_on_a_miss() {
        let tmp = TempDir::new().unwrap();
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        for (zh, en) in [
            ("召回", "recall"),
            ("配置", "config"),
            ("记忆", "memory"),
            ("路径", "path"),
            ("构建", "build"),
            ("同步", "sync"),
            ("鉴权", "auth"),
            ("索引", "index"),
        ] {
            for (query, body) in [(zh, en), (en, zh)] {
                let scope = Scope::Project(format!("test-{query}"));
                let scopes = [scope.as_str()];
                let id = store
                    .write_for_test("a", None, scope.clone(), body, vec![], None)
                    .unwrap();
                let hits = store.agent_search(&scopes, query, None, 5).unwrap();
                assert_eq!(hits.len(), 1, "{query}");
                assert_eq!(hits[0].id, id);

                let literal = store
                    .write_for_test("a", None, scope, query, vec![], None)
                    .unwrap();
                let hits = store.agent_search(&scopes, query, None, 5).unwrap();
                assert_eq!(hits.len(), 1, "{query}");
                assert_eq!(hits[0].id, literal);
            }
        }
    }

    #[test]
    fn translations_reject_ascii_infixes_and_unknown_products() {
        let tmp = TempDir::new().unwrap();
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        store
            .write_for_test("a", None, Scope::Shared, "research", vec![], None)
            .unwrap();
        store
            .write_for_test("a", None, Scope::Shared, "配置与认证", vec![], None)
            .unwrap();
        for query in ["召回", "QuartzDB config", "QuartzDB auth"] {
            assert!(
                store
                    .agent_search(&["shared".into()], query, None, 5)
                    .unwrap()
                    .is_empty(),
                "{query}"
            );
        }
    }

    #[test]
    fn long_preambles_keep_identifiers_and_chinese_at_the_end() {
        let tmp = TempDir::new().unwrap();
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        let scopes = ["shared".into()];
        let prefix = "最近我们在多个环境反复尝试，只有连续打开四五个不同页面之后再连接外接屏幕才能观察到异常现象，之前短时间内也没有遇到类似情况，请帮忙检查";
        for (question, body) in [
            ("QuartzMarker", "QuartzMarker"),
            ("图层抖动", "图层渲染抖动"),
            ("音频设备异常", "音频设备异常"),
        ] {
            let id = store
                .write_for_test("a", None, Scope::Shared, body, vec![], None)
                .unwrap();
            for copies in [1, 20] {
                let raw = format!("{} {question}", prefix.repeat(copies));
                let query = Query::parse(&raw);
                assert_eq!(query.terms.len(), MAX_TERMS);
                assert_eq!(query.pairs.len(), MAX_SHORT);
                let hits = store.agent_search(&scopes, &raw, None, 5).unwrap();
                assert_eq!(hits.first().map(|h| &h.id), Some(&id), "{question}");
            }
        }
        let query = Query::parse(&format!("{prefix} QuartzMarker {prefix} RenderError"));
        for term in ["quartzmarker", "rendererror"] {
            assert!(query.terms.iter().any(|t| t == term));
        }
    }

    #[test]
    fn literal_pairs_survive_synonym_hits_and_rank_first() {
        let tmp = TempDir::new().unwrap();
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        let literal = store
            .write_for_test("a", None, Scope::Shared, "配置与参数", vec![], None)
            .unwrap();
        let alias = store
            .write_for_test(
                "a",
                None,
                Scope::Shared,
                "options",
                vec!["config".into()],
                None,
            )
            .unwrap();
        let hits = store
            .agent_search(&["shared".into()], "配置参数", None, 5)
            .unwrap();
        assert_eq!(
            hits.iter().map(|h| &h.id).collect::<Vec<_>>(),
            [&literal, &alias]
        );
    }

    #[test]
    fn alias_in_tags_gets_no_metadata_bonus() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        let query = Query::parse("配置 选项");
        let score = |body: &str, tags: &str| {
            db.query_row(
                "SELECT 'id','a','shared','now',0,1.0,?1,?2,'gotcha',NULL,'[]',0,NULL,0,'reviewed',-3.0",
                [tags, body],
                |row| query.rank(row, None, 0, PassKind::ExpansionFts { min_matches: 1 }),
            )
            .unwrap()
            .unwrap()
            .score
        };
        let expected = 0.46 * 0.55 * 0.5 + 0.22 * 0.35 / 2.0 + 0.05 + 0.04;
        assert!((score("", r#"["config"]"#) - expected).abs() < 1e-6);
        assert_eq!(score("config", "[]"), score("", r#"["config"]"#));
    }

    #[test]
    fn coverage_counts_pairs_and_caps_overlapping_terms() {
        let q = Query::parse("帮我检查这段很长的配置参数并且定位异常原因 选项");
        assert!(q.terms.len() > 12 && !q.expansions.is_empty());
        assert!(!q.pairs.iter().any(|p| p == "帮我" || p == "并且"));
        assert_eq!(
            q.coverage(1.0),
            1.0 / (12 + q.short.len() + q.pairs.len()) as f32
        );
    }

    #[test]
    fn unknown_identifiers_and_partial_ascii_aliases_do_not_expand() {
        let tmp = TempDir::new().unwrap();
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        store
            .write_for_test(
                "a",
                None,
                Scope::Shared,
                "config settings authentication fts5",
                vec![],
                None,
            )
            .unwrap();
        for query in ["Kubernetes ingress 配置", "Kubernetes auth", "索引问题"] {
            assert!(
                store
                    .agent_search(&["shared".into()], query, None, 5)
                    .unwrap()
                    .is_empty(),
                "{query}"
            );
        }
        store
            .write_for_test(
                "a",
                None,
                Scope::Shared,
                "authentication authorization",
                vec![],
                None,
            )
            .unwrap();
        assert_eq!(
            store
                .agent_search(&["shared".into()], "Kubernetes auth", None, 5)
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn mixed_queries_can_match_separated_pairs_without_ignoring_unknown_identifiers() {
        let tmp = TempDir::new().unwrap();
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        let scope = Scope::Project("audio".into());
        let scopes = [scope.as_str()];
        store
            .write_for_test("a", None, scope.clone(), "Studio settings", vec![], None)
            .unwrap();
        let id = store
            .write_for_test(
                "a",
                None,
                scope.clone(),
                "音频设备切换后，输出可能有延迟。",
                vec![],
                None,
            )
            .unwrap();
        let noise = store
            .write_for_test("a", None, scope, "音频格式与压缩规则", vec![], None)
            .unwrap();
        store
            .write_for_test("a", None, Scope::Shared, "Quasar settings", vec![], None)
            .unwrap();
        let hits = store
            .agent_search(&scopes, "Studio 音频输出延迟", None, 5)
            .unwrap();
        assert!(hits.iter().any(|h| h.id == id));
        assert!(!hits.iter().any(|h| h.id == noise));
        assert!(store
            .agent_search(&scopes, "Quasar 音频输出延迟", None, 5)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn expiry_precedes_both_search_and_recent_candidate_limits() {
        let tmp = TempDir::new().unwrap();
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        let dir = tmp.path().join("vault/facts");
        let now = now_secs();
        // Build a vault snapshot with a low-ranked, older, evergreen rule behind
        // more expired matches than either the search or recent query fetches.
        for i in 0..=105 {
            let id = ulid::Ulid::new().to_string();
            let (age_days, metadata) = if i == 0 {
                (10, "confidence: 0.1")
            } else {
                (2, "confidence: 1.0\nttl_days: 1")
            };
            let created = super::super::format_rfc3339(now - age_days * 86_400);
            std::fs::write(
                dir.join(format!("{id}.md")),
                format!("---\nid: {id}\nauthor: test\nscope: shared\ncreated: {created}\n{metadata}\n---\nCounterexample 词组 {i}"),
            ).unwrap();
        }
        store.reconcile().unwrap();
        let recent = store.list_active_recent(Some("shared"), 24 * 30).unwrap();
        assert_eq!(recent.len(), 1);
        assert!(recent[0].snippet.ends_with("词组 0"));
        assert_eq!(store.list_recent(None, 24 * 30).unwrap().len(), 100);
        for query in ["counterexample", "词组"] {
            let opts = SearchOpts {
                query,
                scope: Some("shared"),
                top_k: 1,
                ..Default::default()
            };
            let hits = store.search_active_unlogged(&opts).unwrap();
            assert_eq!(hits.len(), 1);
            assert_eq!(hits[0].id, recent[0].id);
            assert_ne!(store.search_unlogged(&opts).unwrap()[0].id, recent[0].id);
        }
    }

    #[test]
    fn indexes_title_and_path_and_keeps_short_queries_scoped() {
        let tmp = TempDir::new().unwrap();
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        let proposal = store
            .propose_with_details(
                "tester",
                None,
                Scope::Project("example".into()),
                "Avoid blocking the rendering thread.",
                vec![],
                None,
                None,
                None,
                false,
                Some(Kind::Invariant),
                Some("LayoutFreeze 卡顿".into()),
                ProposalDetails {
                    applies_to: vec!["src/terminal/**".into()],
                    subsystem: Some("desktop".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        let ProposeResult::Accepted { id } = proposal else {
            panic!("proposal rejected");
        };
        assert!(store
            .search("LayoutFreeze", None, 10, false)
            .unwrap()
            .is_empty());
        store.review(&id, Verdict::Approve).unwrap();
        store.reconcile().unwrap();
        for query in [
            "layoutfreeze",
            "卡顿",
            "terminal",
            "卡顿 UI",
            "LayoutFreeze卡顿",
            "卡顿怎么办",
        ] {
            let opts = SearchOpts {
                query,
                top_k: 4,
                scope: Some("project:example"),
                kinds: vec![Kind::Invariant],
                subsystem: Some("desktop"),
                ..Default::default()
            };
            let hits = store.search_with_opts(&opts).unwrap();
            assert_eq!(hits.len(), 1, "{query}");
            assert_eq!(hits[0].id, id);
            assert!(store
                .search_with_opts(&SearchOpts {
                    scope: Some("shared"),
                    ..opts
                })
                .unwrap()
                .is_empty());
        }
    }

    #[test]
    fn project_paths_accept_relative_components_only() {
        assert_eq!(
            normalize_project_path(r".\src//界面/./app.ts").as_deref(),
            Some("src/界面/app.ts")
        );
        assert_eq!(normalize_project_path(".env").as_deref(), Some(".env"));
        for path in [
            "",
            ".",
            "./",
            "../src",
            "src/../app.ts",
            r"src\..\app.ts",
            "/src/app.ts",
            r"\\host\src",
            r"C:\src",
            "./C:/src",
            "~/src",
            "file:///src",
        ] {
            assert_eq!(normalize_project_path(path), None, "{path}");
        }
    }

    #[test]
    fn windows_path_boost_and_utf8_snippet_use_the_matching_term() {
        let tmp = TempDir::new().unwrap();
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        let body = format!("{}。窗口拉伸会触发 resize。", "长文".repeat(48));
        for pattern in ["src/widgets/**", "src/render/**"] {
            store
                .write_for_test_full(
                    "tester",
                    None,
                    Scope::Shared,
                    &body,
                    vec![],
                    Some(0.7),
                    Kind::Gotcha,
                    Some(pattern.to_owned()),
                    vec![pattern.into()],
                    vec![],
                )
                .unwrap();
        }
        let hits = store
            .search_with_opts(&SearchOpts {
                query: "拖动窗口拉伸卡顿",
                top_k: 5,
                current_path: Some(r".\src\widgets\terminal.rs"),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].subsystem.as_deref(), Some("src/widgets/**"));
        assert!(hits[0].score > hits[1].score);
        assert!(hits[0].snippet.contains("窗口拉伸"));
        let outside = store
            .search_with_opts(&SearchOpts {
                query: "拖动窗口拉伸卡顿",
                top_k: 5,
                current_path: Some("src/widgets/../render/terminal.rs"),
                ..Default::default()
            })
            .unwrap();
        assert!(outside.iter().all(|h| h.score < hits[0].score - 0.09));
    }

    #[test]
    fn queries_are_bounded_and_metrics_never_copy_input() {
        let tmp = TempDir::new().unwrap();
        let mut store = MemoryStore::open(tmp.path()).unwrap();
        store
            .write_for_test(
                "tester",
                None,
                Scope::Shared,
                "PrivateMarker 模块",
                vec![],
                None,
            )
            .unwrap();
        let query = format!("PrivateMarker {}", "A9中文字典，\"* OR /".repeat(1024));
        let opts = SearchOpts {
            query: &query,
            top_k: 10,
            ..Default::default()
        };
        let before = std::fs::read(store.metrics.path()).unwrap();
        assert_eq!(store.search_unlogged(&opts).unwrap().len(), 1);
        assert_eq!(before, std::fs::read(store.metrics.path()).unwrap());
        assert_eq!(store.search_with_opts(&opts).unwrap().len(), 1);
        assert_eq!(store.search("模块", None, 10, false).unwrap().len(), 1);
        let log = std::fs::read_to_string(store.metrics.path()).unwrap();
        assert_eq!(log.matches("\"kind\":\"search\"").count(), 2);
        for marker in ["PrivateMarker", "模块", "\"query\""] {
            assert!(!log.contains(marker));
        }
    }
}
