//! M5 metrics 事件流(Phase 10.5)。
//!
//! `.kode/metrics.jsonl` append-only,一行一个 JSON 事件。**不 fsync** —
//! 事件偶尔丢一两条可接受(crash 时最多丢最近几条),换更高的吞吐。
//!
//! ## 事件 schema
//!
//! ```json
//! {"ts": 1717689600, "kind": "propose", "author": "codebuddy", "scope": "project:kode", "fact_id": "01J..."}
//! {"ts": 1717689700, "kind": "approve", "author": "user", "fact_id": "01J..."}
//! {"ts": 1717689800, "kind": "search", "author": "codebuddy", "top_k": 5}
//! {"ts": 1717689900, "kind": "recall_clicked", "author": "user", "fact_id": "01J..."}
//! ```
//!
//! ## 不变量
//!
//! 1. **append-only**:`open()` 用 `OpenOptions::append(true)`,任何调用方都不许 truncate
//! 2. **streaming aggregate**:`aggregate_7d()` 一行一行读,不 load 全文件
//! 3. **坏行容忍**:解析失败的行直接跳过,不 panic、不 abort
//! 4. **不阻塞调用方**:`append()` 失败用 `tracing::warn!` 记 log,**不传错**
//!    (memory 主路径不能因为 metrics 写失败就 fail)

use serde::{Deserialize, Serialize};
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// 事件类型。snake_case 序列化到 jsonl,与 ROADMAP §10.5 文档对齐。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum EventKind {
    /// agent 提议一条新 fact(无论是否成功 — 失败也记)
    Propose,
    /// 用户审核 → approve
    Approve,
    /// 用户审核 → edit-then-approve
    EditThenApprove,
    /// 用户审核 → reject
    Reject,
    /// 用户审核 → blacklist
    Blacklist,
    /// agent 调 search(top_k 不为空)
    Search,
    /// agent 真实召回命中(带 `hit_ids` + `session_id`),用于近 30 天计数重算。
    /// 与 `Search` 的区别:`Search` 是任何检索埋点(含 owner 设置页自搜),
    /// `Recall` 只在命中确实计入 `facts.recall_count_30d` 时写。
    Recall,
    /// 用户在 GUI Browse 点击了某条结果(召回反馈)
    RecallClicked,
    Useful,
    Disputed,
    Verified,
    RelationSuggested,
    RelationAccepted,
    RelationFollowed,
    /// 用户/系统 deprecate 一条 fact
    Deprecate,
    /// Tier 1:用户原话直接进入 facts/,可在审计流中 Revert
    AutoCommit,
    /// Tier 2:推断类记忆进入 14 天观察池
    Stage,
    /// 观察池中的记忆因跨会话二次复现或有用反馈转入 facts/
    Promote,
    /// 观察池中的记忆到期未被再次复现
    StageExpired,
    /// 观察池中的记忆被反馈无用后立即淘汰
    Evict,
    /// 同一规则再次出现,只向已有条目追加证据
    Merge,
    /// 所有者撤销一条自动入库的记忆
    Revert,
    /// Tier 0:提案被硬排除,任何位置都没有写入
    Excluded,
}

impl EventKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Propose => "propose",
            Self::Approve => "approve",
            Self::EditThenApprove => "edit_then_approve",
            Self::Reject => "reject",
            Self::Blacklist => "blacklist",
            Self::Search => "search",
            Self::Recall => "recall",
            Self::RecallClicked => "recall_clicked",
            Self::RelationSuggested => "relation_suggested",
            Self::RelationAccepted => "relation_accepted",
            Self::RelationFollowed => "relation_followed",
            Self::Useful => "useful",
            Self::Disputed => "disputed",
            Self::Verified => "verified",
            Self::Deprecate => "deprecate",
            Self::AutoCommit => "auto_commit",
            Self::Stage => "stage",
            Self::Promote => "promote",
            Self::StageExpired => "stage_expired",
            Self::Evict => "evict",
            Self::Merge => "merge",
            Self::Revert => "revert",
            Self::Excluded => "excluded",
        }
    }

    /// 是否算"用户对 propose 的处置"(用于接受率分母)
    pub fn is_review_terminal(self) -> bool {
        matches!(
            self,
            Self::Approve | Self::EditThenApprove | Self::Reject | Self::Blacklist
        )
    }

    /// 是否算"接受"(用于接受率分子)。自动入库不经过人审,不计入接受率。
    pub fn is_accept(self) -> bool {
        matches!(self, Self::Approve | Self::EditThenApprove)
    }

    /// 自动入库及其后续动作。它们不占用待审名额,也不点亮红点。
    pub fn is_admission(self) -> bool {
        matches!(
            self,
            Self::AutoCommit
                | Self::Stage
                | Self::Promote
                | Self::StageExpired
                | Self::Evict
                | Self::Merge
                | Self::Revert
                | Self::Excluded
        )
    }
}

/// 一条事件。所有字段都是可选,各 kind 用到不同子集 — 留单一结构体减少 enum 分支。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MetricsEvent {
    pub ts: i64,
    pub kind: EventKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fact_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_k: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hit_id: Option<String>,
    /// 一次 agent 召回实际计入的 fact ids(见 `EventKind::Recall`)。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hit_ids: Option<Vec<String>>,
    /// 去重维度:同一 session × 同一 fact 只计一次。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// 提案置信度。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f32>,
    /// 提案的种类(gotcha / invariant / ...)。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fact_kind: Option<String>,
    /// 提案由哪种信号产生,见 `store::Trigger`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger_source: Option<String>,
    /// 查重时最相似条目的相似度,无候选时缺省。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_dup_similarity: Option<f32>,
    /// 提案被分到的档位:0 排除 / 1 自动入库 / 2 观察池 / 3 人审。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tier: Option<u8>,
}

impl MetricsEvent {
    /// 工厂:用 EventKind 起手,链式补字段。比直接 struct literal 写得短。
    pub fn new(kind: EventKind) -> Self {
        Self {
            ts: now_secs(),
            kind,
            author: None,
            fact_id: None,
            scope: None,
            query: None,
            top_k: None,
            hit_id: None,
            hit_ids: None,
            session_id: None,
            reason: None,
            confidence: None,
            fact_kind: None,
            trigger_source: None,
            top_dup_similarity: None,
            tier: None,
        }
    }

    pub fn author(mut self, v: impl Into<String>) -> Self {
        self.author = Some(v.into());
        self
    }
    pub fn fact_id(mut self, v: impl Into<String>) -> Self {
        self.fact_id = Some(v.into());
        self
    }
    pub fn scope(mut self, v: impl Into<String>) -> Self {
        self.scope = Some(v.into());
        self
    }
    pub fn query(mut self, v: impl Into<String>) -> Self {
        self.query = Some(v.into());
        self
    }
    pub fn top_k(mut self, v: usize) -> Self {
        self.top_k = Some(v);
        self
    }
    pub fn hit_id(mut self, v: impl Into<String>) -> Self {
        self.hit_id = Some(v.into());
        self
    }
    pub fn hit_ids(mut self, v: Vec<String>) -> Self {
        self.hit_ids = Some(v);
        self
    }
    pub fn session_id(mut self, v: impl Into<String>) -> Self {
        self.session_id = Some(v.into());
        self
    }
    pub fn reason(mut self, v: impl Into<String>) -> Self {
        self.reason = Some(v.into());
        self
    }
    pub fn confidence(mut self, v: f32) -> Self {
        self.confidence = Some(v);
        self
    }
    pub fn fact_kind(mut self, v: impl AsRef<str>) -> Self {
        self.fact_kind = Some(v.as_ref().to_owned());
        self
    }
    pub fn trigger_source(mut self, v: impl AsRef<str>) -> Self {
        self.trigger_source = Some(v.as_ref().to_owned());
        self
    }
    pub fn top_dup_similarity(mut self, v: f32) -> Self {
        self.top_dup_similarity = Some(v);
        self
    }
    pub fn tier(mut self, v: u8) -> Self {
        self.tier = Some(v);
        self
    }
}

/// 7 天聚合输出。给 GUI hover 卡片 + CLI dashboard 用。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Aggregate7d {
    /// 各 kind 计数(7 天窗口内)
    pub by_kind: std::collections::HashMap<String, u64>,
    /// 总事件数(7 天窗口内,所有 kind 合)
    pub totals: u64,
    /// 接受率 = (approve + edit_then_approve) / (approve + edit_then_approve + reject + blacklist)
    /// 分母为 0 时返回 None
    pub accept_rate: Option<f32>,
    /// 按 author 分组的接受率
    pub by_author_accept_rate: std::collections::HashMap<String, AuthorAcceptRate>,
    /// 今日(0 点至现在)的 propose 总数 — GUI hover 卡片直接显示
    pub today_proposes: u64,
    /// 7 天内自动进入 facts/ 的条数(含观察池转正)。
    pub auto_committed: u64,
    /// 7 天内进入观察池的条数。
    pub staged: u64,
    /// 7 天内被所有者撤销的自动入库条数。
    pub reverted: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AuthorAcceptRate {
    pub accepts: u64,
    pub total_reviews: u64,
    /// rate = accepts / total_reviews,分母 0 时为 None
    pub rate: Option<f32>,
}

/// 写入端:并发安全的 append-only 句柄。
///
/// 内部用 `Mutex<File>` 串行 write — `metrics.jsonl` 写入很轻(一行 ~200B),
/// 不需要 lock-free。读端走 `aggregate_7d()` 重新打开文件流式读,与写互不影响。
pub struct MetricsLog {
    path: PathBuf,
    file: Mutex<File>,
}

impl MetricsLog {
    /// 打开 `<root>/.kode/metrics.jsonl`(append 模式,不存在则创建)。
    /// 父目录由 `MemoryStore::open` 提前建好,这里只 OpenOptions。
    pub fn open(root: impl AsRef<Path>) -> std::io::Result<Self> {
        let path = root.as_ref().join(".kode").join("metrics.jsonl");
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        OpenOptions::new().create(true).append(true).open(&path)?;
        // Stable lock inode across renames, including other MCP processes.
        // Windows byte-range locking requires a handle with read or write access.
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path.with_extension("lock"))?;
        Ok(Self {
            path,
            file: Mutex::new(file),
        })
    }

    /// Append 一条事件。失败只 log,不返错 — memory 主路径不能因为 metrics 挂掉。
    pub fn append(&self, event: &MetricsEvent) {
        let line = match serde_json::to_string(event) {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!("metrics serialize failed: {}", e);
                return;
            }
        };
        if let Err(e) = self.write_line(&line) {
            tracing::warn!("metrics write failed: {}", e);
        }
    }

    fn generation(&self, index: usize) -> PathBuf {
        if index == 0 {
            self.path.clone()
        } else {
            self.path.with_extension(format!("jsonl.{index}"))
        }
    }

    fn write_line(&self, line: &str) -> std::io::Result<()> {
        let lock = self
            .file
            .lock()
            .map_err(|_| std::io::Error::other("metrics mutex poisoned"))?;
        fs2::FileExt::lock_exclusive(&*lock)?;
        let result = (|| {
            if self
                .path
                .metadata()
                .is_ok_and(|m| m.len() >= 8 * 1024 * 1024)
            {
                for index in (0..3).rev() {
                    let from = self.generation(index);
                    if from.exists() {
                        std::fs::rename(from, self.generation(index + 1))?;
                    }
                }
            }
            let mut file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.path)?;
            writeln!(file, "{line}")
        })();
        fs2::FileExt::unlock(&*lock)?;
        result
    }

    fn lines(&self) -> std::io::Result<impl Iterator<Item = std::io::Result<String>>> {
        let lock = self
            .file
            .lock()
            .map_err(|_| std::io::Error::other("metrics mutex poisoned"))?;
        fs2::FileExt::lock_shared(&*lock)?;
        let files = (0..=3)
            .rev()
            .filter_map(|i| match File::open(self.generation(i)) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                result => Some(result),
            })
            .collect::<std::io::Result<Vec<_>>>();
        fs2::FileExt::unlock(&*lock)?;
        Ok(files?.into_iter().flat_map(|f| BufReader::new(f).lines()))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// 读取最近 7 天事件并聚合。streaming 读取,大文件不会 OOM。
    /// 坏行(JSON parse error)直接跳过,不影响其它行。
    pub fn aggregate_7d(&self) -> std::io::Result<Aggregate7d> {
        self.aggregate_7d_at(now_secs())
    }

    /// `aggregate_7d()` 的确定性版本:7 天窗口和「今日」边界全部由传入的 `now` 决定。
    /// 生产路径传 `now_secs()`,测试传固定时间戳 — 写入与聚合共用同一个 `now`,
    /// 跨午夜时不会出现事件按旧的一天算、聚合按新的一天算。
    fn aggregate_7d_at(&self, now: i64) -> std::io::Result<Aggregate7d> {
        let cutoff_7d = now - 7 * 24 * 3600;
        // "今日"= `now` 所在 utc 日 0 点 之后(简化 — GUI 需求是粗略数字,不必处理时区)
        let cutoff_today = now - (now % 86400);

        let mut agg = Aggregate7d::default();

        // 中间累积(by author 的 accepts/total_reviews)
        let mut by_author: std::collections::HashMap<String, (u64, u64)> =
            std::collections::HashMap::new();

        for line in self.lines()? {
            let line = match line {
                Ok(l) => l,
                Err(_) => continue,
            };
            if line.trim().is_empty() {
                continue;
            }
            let event: MetricsEvent = match serde_json::from_str(&line) {
                Ok(e) => e,
                Err(_) => continue,
            };
            if event.ts < cutoff_7d {
                continue;
            }
            agg.totals += 1;
            *agg.by_kind
                .entry(event.kind.as_str().to_string())
                .or_insert(0) += 1;

            if event.kind == EventKind::Propose && event.ts >= cutoff_today {
                agg.today_proposes += 1;
            }
            match event.kind {
                EventKind::AutoCommit | EventKind::Promote => agg.auto_committed += 1,
                EventKind::Stage => agg.staged += 1,
                EventKind::Revert => agg.reverted += 1,
                _ => {}
            }

            if event.kind.is_review_terminal() {
                if let Some(a) = &event.author {
                    let entry = by_author.entry(a.clone()).or_insert((0, 0));
                    entry.1 += 1; // total
                    if event.kind.is_accept() {
                        entry.0 += 1; // accepts
                    }
                }
            }
        }

        // 总接受率
        let total_accepts = by_author.values().map(|(a, _)| *a).sum::<u64>();
        let total_reviews = by_author.values().map(|(_, t)| *t).sum::<u64>();
        agg.accept_rate = if total_reviews > 0 {
            Some(total_accepts as f32 / total_reviews as f32)
        } else {
            None
        };

        for (author, (accepts, total)) in by_author {
            let rate = if total > 0 {
                Some(accepts as f32 / total as f32)
            } else {
                None
            };
            agg.by_author_accept_rate.insert(
                author,
                AuthorAcceptRate {
                    accepts,
                    total_reviews: total,
                    rate,
                },
            );
        }

        Ok(agg)
    }

    /// 按 fact_id 聚合最近 30 天 `recall` 事件里的 `hit_ids`。
    /// `store.aggregate_recall_30d()` 用它重算 `facts.recall_count_30d`;
    /// 去重(同一 session × 同一 fact)已由写入端的 `recall_seen` 表保证,
    /// 这里只按窗口累加,并忽略单条事件内重复的 id。
    pub fn count_recall_30d(&self) -> std::io::Result<std::collections::HashMap<String, u32>> {
        let cutoff = now_secs() - 30 * 24 * 3600;
        let mut out: std::collections::HashMap<String, u32> = std::collections::HashMap::new();

        for line in self.lines()? {
            let Ok(line) = line else { continue };
            if line.trim().is_empty() {
                continue;
            }
            let event: MetricsEvent = match serde_json::from_str(&line) {
                Ok(e) => e,
                Err(_) => continue,
            };
            if event.ts < cutoff || event.kind != EventKind::Recall {
                continue;
            }
            let Some(ids) = event.hit_ids else { continue };
            let mut seen = std::collections::HashSet::new();
            for id in ids {
                if seen.insert(id.clone()) {
                    *out.entry(id).or_insert(0) += 1;
                }
            }
        }
        Ok(out)
    }

    /// 按 fact_id 取该 fact 在最近 30 天的 recall_clicked 次数。
    /// 给 store.rs 的后台聚合 task 用,UPSERT 进 facts.recall_clicked_count_30d。
    pub fn count_recall_clicked_30d(
        &self,
    ) -> std::io::Result<std::collections::HashMap<String, u32>> {
        let now = now_secs();
        let cutoff = now - 30 * 24 * 3600;
        let mut out: std::collections::HashMap<String, u32> = std::collections::HashMap::new();

        for line in self.lines()? {
            let line = match line {
                Ok(l) => l,
                Err(_) => continue,
            };
            if line.trim().is_empty() {
                continue;
            }
            let event: MetricsEvent = match serde_json::from_str(&line) {
                Ok(e) => e,
                Err(_) => continue,
            };
            if event.ts < cutoff {
                continue;
            }
            if event.kind == EventKind::RecallClicked {
                if let Some(id) = event.fact_id {
                    *out.entry(id).or_insert(0) += 1;
                }
            }
        }
        Ok(out)
    }
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    // 固定 UTC 日界:窗口/今日相关的测试不依赖运行时的真实时钟。
    const TEST_DAY_START: i64 = 20_000 * 86400;

    fn make_log(tmp: &TempDir) -> MetricsLog {
        // .kode 目录得先有(模拟 MemoryStore::open 已建)
        std::fs::create_dir_all(tmp.path().join(".kode")).unwrap();
        MetricsLog::open(tmp.path()).unwrap()
    }

    #[test]
    fn append_and_read_roundtrip() {
        let tmp = TempDir::new().unwrap();
        let log = make_log(&tmp);
        let ev = MetricsEvent::new(EventKind::Propose)
            .author("codebuddy")
            .scope("project:kode")
            .fact_id("01J");
        log.append(&ev);
        log.append(
            &MetricsEvent::new(EventKind::Approve)
                .author("user")
                .fact_id("01J"),
        );
        // 文件存在且非空
        let content = std::fs::read_to_string(log.path()).unwrap();
        let lines: Vec<&str> = content.lines().filter(|l| !l.trim().is_empty()).collect();
        assert_eq!(lines.len(), 2);
        // 每行可解析回 MetricsEvent
        let ev0: MetricsEvent = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(ev0.kind, EventKind::Propose);
        assert_eq!(ev0.author.as_deref(), Some("codebuddy"));
    }

    #[test]
    fn aggregate_7d_window_cutoff() {
        let tmp = TempDir::new().unwrap();
        let log = make_log(&tmp);

        let now = TEST_DAY_START + 12 * 3600;
        // 8 天前的事件 — 应被过滤
        let mut old = MetricsEvent::new(EventKind::Propose).author("a");
        old.ts = now - 8 * 86400;
        log.append(&old);
        // 1 小时前的事件 — 应被计入
        let mut recent = MetricsEvent::new(EventKind::Propose).author("a");
        recent.ts = now - 3600;
        log.append(&recent);

        let agg = log.aggregate_7d_at(now).unwrap();
        assert_eq!(agg.totals, 1);
        assert_eq!(agg.by_kind.get("propose").copied(), Some(1));
    }

    #[test]
    fn malformed_lines_tolerated() {
        let tmp = TempDir::new().unwrap();
        let log = make_log(&tmp);

        // 写一条好的、一条坏的、一条好的
        log.append(&MetricsEvent::new(EventKind::Search).query("pty"));
        // 直接往文件里塞一行垃圾
        {
            use std::io::Write as _;
            let mut f = OpenOptions::new().append(true).open(log.path()).unwrap();
            writeln!(f, "this is not json").unwrap();
            writeln!(f, "{{not really valid").unwrap();
        }
        log.append(&MetricsEvent::new(EventKind::Search).query("gui"));

        let agg = log.aggregate_7d().unwrap();
        // 坏行直接跳过 — 仍算 2 条 search
        assert_eq!(agg.by_kind.get("search").copied(), Some(2));
    }

    #[test]
    fn by_author_accept_rate() {
        let tmp = TempDir::new().unwrap();
        let log = make_log(&tmp);

        // codebuddy: 2 approve / 1 reject → 67%
        log.append(&MetricsEvent::new(EventKind::Approve).author("codebuddy"));
        log.append(&MetricsEvent::new(EventKind::Approve).author("codebuddy"));
        log.append(&MetricsEvent::new(EventKind::Reject).author("codebuddy"));
        // claude: 1 approve / 1 blacklist → 50%
        log.append(&MetricsEvent::new(EventKind::Approve).author("claude"));
        log.append(&MetricsEvent::new(EventKind::Blacklist).author("claude"));
        // 非 review 事件不算
        log.append(&MetricsEvent::new(EventKind::Search).author("codebuddy"));

        let agg = log.aggregate_7d().unwrap();
        let cb = agg.by_author_accept_rate.get("codebuddy").unwrap();
        assert_eq!(cb.accepts, 2);
        assert_eq!(cb.total_reviews, 3);
        assert!((cb.rate.unwrap() - 0.6667).abs() < 1e-3);

        let cl = agg.by_author_accept_rate.get("claude").unwrap();
        assert_eq!(cl.accepts, 1);
        assert_eq!(cl.total_reviews, 2);
        assert!((cl.rate.unwrap() - 0.5).abs() < 1e-3);

        // 总接受率 = (2+1) / (3+2) = 60%
        assert!((agg.accept_rate.unwrap() - 0.6).abs() < 1e-3);
    }

    #[test]
    fn aggregate_on_missing_file_returns_empty() {
        let tmp = TempDir::new().unwrap();
        std::fs::create_dir_all(tmp.path().join(".kode")).unwrap();
        // 不调 append,直接 open + aggregate(file 不存在等同空)
        let log = MetricsLog::open(tmp.path()).unwrap();
        // 这里 open 已经 create 了空文件,所以再删掉模拟不存在
        std::fs::remove_file(log.path()).unwrap();
        let agg = log.aggregate_7d().unwrap();
        assert_eq!(agg.totals, 0);
        assert!(agg.accept_rate.is_none());
    }

    #[test]
    fn recall_clicked_30d_count_by_fact_id() {
        let tmp = TempDir::new().unwrap();
        let log = make_log(&tmp);

        // fact A 被点 3 次,fact B 被点 1 次
        for _ in 0..3 {
            log.append(
                &MetricsEvent::new(EventKind::RecallClicked)
                    .fact_id("A")
                    .query("pty"),
            );
        }
        log.append(
            &MetricsEvent::new(EventKind::RecallClicked)
                .fact_id("B")
                .query("gui"),
        );
        // 一条 31 天前的应被过滤
        let mut old = MetricsEvent::new(EventKind::RecallClicked).fact_id("A");
        old.ts = now_secs() - 31 * 86400;
        log.append(&old);

        let counts = log.count_recall_clicked_30d().unwrap();
        assert_eq!(counts.get("A").copied(), Some(3));
        assert_eq!(counts.get("B").copied(), Some(1));
    }

    #[test]
    fn recall_30d_counts_hit_ids_within_window() {
        let tmp = TempDir::new().unwrap();
        let log = make_log(&tmp);
        log.append(
            &MetricsEvent::new(EventKind::Recall)
                .session_id("session-a")
                .hit_ids(vec!["A".into(), "B".into(), "A".into()])
                .query("pty"),
        );
        log.append(
            &MetricsEvent::new(EventKind::Recall)
                .session_id("session-b")
                .hit_ids(vec!["A".into()]),
        );
        // 搜索埋点没有 hit_ids,不能污染召回计数
        log.append(&MetricsEvent::new(EventKind::Search).query("pty").top_k(2));
        let mut old = MetricsEvent::new(EventKind::Recall).hit_ids(vec!["A".into(), "B".into()]);
        old.ts = now_secs() - 31 * 86400;
        log.append(&old);
        let counts = log.count_recall_30d().unwrap();
        assert_eq!(counts.get("A").copied(), Some(2));
        assert_eq!(counts.get("B").copied(), Some(1));
    }

    #[test]
    fn recall_event_roundtrips_hit_ids_and_session() {
        let tmp = TempDir::new().unwrap();
        let log = make_log(&tmp);
        log.append(
            &MetricsEvent::new(EventKind::Recall)
                .session_id("session-a")
                .hit_ids(vec!["A".into()]),
        );
        let line = std::fs::read_to_string(log.path()).unwrap();
        let ev: MetricsEvent = serde_json::from_str(line.lines().next().unwrap()).unwrap();
        assert_eq!(ev.kind, EventKind::Recall);
        assert_eq!(ev.session_id.as_deref(), Some("session-a"));
        assert_eq!(ev.hit_ids, Some(vec!["A".into()]));
    }

    #[test]
    fn today_proposes_only_within_today() {
        let tmp = TempDir::new().unwrap();
        let log = make_log(&tmp);

        let now = TEST_DAY_START + 12 * 3600; // 当日 12:00 UTC
                                              // 1 小时前(今日内)
        let mut a = MetricsEvent::new(EventKind::Propose).author("x");
        a.ts = now - 3600;
        log.append(&a);
        // 2 天前(今日外,7 天内)
        let mut b = MetricsEvent::new(EventKind::Propose).author("x");
        b.ts = now - 2 * 86400;
        log.append(&b);

        let agg = log.aggregate_7d_at(now).unwrap();
        assert_eq!(agg.today_proposes, 1);
        // 7 天内 propose 总计是 2
        assert_eq!(agg.by_kind.get("propose").copied(), Some(2));
    }

    #[test]
    fn today_proposes_boundary_crosses_midnight_with_injected_now() {
        let midnight = TEST_DAY_START + 86400;
        let yesterday_late = midnight - 3600; // 前一日 23:00 UTC
        let mut a = MetricsEvent::new(EventKind::Propose).author("x");
        a.ts = yesterday_late;

        // 午夜前一秒:该事件仍在「今日」内
        let before_tmp = TempDir::new().unwrap();
        let before = make_log(&before_tmp);
        before.append(&a);
        let agg = before.aggregate_7d_at(midnight - 1).unwrap();
        assert_eq!(agg.today_proposes, 1);
        assert_eq!(agg.by_kind.get("propose").copied(), Some(1));

        // 午夜后一秒:同一条事件已出「今日」,恰好落在日界上的事件计入
        let after_tmp = TempDir::new().unwrap();
        let after = make_log(&after_tmp);
        after.append(&a);
        let mut at_boundary = MetricsEvent::new(EventKind::Propose).author("x");
        at_boundary.ts = midnight;
        after.append(&at_boundary);
        let agg = after.aggregate_7d_at(midnight + 1).unwrap();
        assert_eq!(agg.today_proposes, 1);
        // 7 天内 propose 总计是 2
        assert_eq!(agg.by_kind.get("propose").copied(), Some(2));
        assert_eq!(agg.totals, 2);
    }
}

#[test]
fn rotation_reopens_other_writers_and_bounds_history() {
    let dir = tempfile::tempdir().unwrap();
    let a = MetricsLog::open(dir.path()).unwrap();
    let b = MetricsLog::open(dir.path()).unwrap();
    for _ in 0..5 {
        OpenOptions::new()
            .write(true)
            .open(a.path())
            .unwrap()
            .set_len(8 * 1024 * 1024)
            .unwrap();
        a.write_line("one").unwrap();
    }
    b.write_line("two").unwrap();
    assert_eq!(std::fs::read_to_string(a.path()).unwrap(), "one\ntwo\n");
    assert!(a.generation(3).exists());
    assert!(!a.generation(4).exists());
}
