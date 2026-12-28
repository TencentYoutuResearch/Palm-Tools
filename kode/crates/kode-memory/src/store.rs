//! 存储层:facts/*.md (source of truth) + pending/*.md + SQLite FTS5 索引。
//!
//! 关键不变量(`.specops/specs/memory-design.md` §8):
//! 1. 进程内复用 MemoryStore，跨进程写入通过 .kode/vault.lock 串行化
//! 2. Markdown 原子替换后提交索引事务，崩溃后由 reconcile 修复
//! 3. id 是 ULID,可排序文件名安全
//! 4. **agent 不能直接写 facts**:只有用户自己的原话经宿主核实后可自动入库
//!    (`review_mode: auto_committed`,可一键 Revert),其余推断先进入 `staged/`
//!    观察池或 `pending/` 审核,见 `store/admission.rs`
//! 5. FTS5 必须用 trigram tokenizer(unicode61 不分词中文)
//! 6. `vault/` 下的 markdown 是 source of truth;`.kode/` 下是私有索引(可重建)
//! 7. Obsidian-compat 布局:Obsidian 在 root/vault/ 打开,看不到 SQLite / budget
//! 8. reconcile 跳过普通笔记，已知事实损坏时保留上次完整索引并报告错误

mod browse;
mod persistence;
pub use browse::{FactEdge, FactPage, OwnerFact};
pub(crate) use persistence::exclusive_lock;

use anyhow::{Context, Result};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::fact::{render_obsidian_links, Fact, FactMeta, Kind, ReviewMode, Scope};
use crate::metrics::{EventKind, MetricsEvent, MetricsLog};

#[path = "admission.rs"]
mod admission;
#[path = "context.rs"]
mod context;
#[path = "exclusion.rs"]
mod exclusion;
#[path = "proposals.rs"]
mod proposals;
#[path = "similarity.rs"]
pub(crate) mod similarity;
pub use admission::{
    high_risk, AutoCommitRecord, Experience, ProjectExperience, RevertReport, Signal, StagedRecord,
    Tier, Trigger, STAGED_RANK_FACTOR, STAGED_TTL_DAYS,
};
pub use context::{FactHealth, STARTUP_CONTEXT_BUDGET_BYTES};
/// Coverage of a short text in a longer one, for dual-write parity checks.
#[doc(hidden)]
pub fn similarity_coverage(needle: &str, haystack: &str) -> f32 {
    similarity::coverage(needle, haystack)
}
pub use proposals::ProposalDetails;

/// 可复用的检索 / 列表结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchHit {
    pub id: String,
    pub author: String,
    pub scope: String,
    pub created: String,
    pub confidence: f32,
    pub tags: Vec<String>,
    pub snippet: String,
    pub score: f32,
    /// 2026-06+:种类(默认 `gotcha`)
    #[serde(default)]
    pub kind: String,
    /// 2026-06+:子系统(可空)
    #[serde(default)]
    pub subsystem: Option<String>,
    /// 2026-07+:人类可读标题
    #[serde(default)]
    pub title: Option<String>,
    /// 近 30 天被 agent 真实召回的次数(见 `record_recall`)。
    /// 可选字段:老 bridge / 老 MCP 输出没有它时反序列化成 0。
    #[serde(default)]
    pub recall_count: i64,
    /// One-hop relation context, capped by the search path to keep MCP output bounded.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub relations: Vec<RelationSummary>,
    /// The note is still in the observation pool: searchable so an agent can
    /// confirm it, but not part of the reviewed pool.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub staged: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RelationSummary {
    pub id: String,
    pub kind: String,
    /// `symmetric`, `outgoing`, or `incoming`.
    pub direction: String,
    pub title: Option<String>,
    pub snippet: String,
}

/// 检索过滤器(2026-06+)。所有字段都是可选叠加;空 = 不限制。
#[derive(Debug, Clone, Default)]
pub struct SearchFilter<'a> {
    /// 限定 scope(如 "project:kode" / "shared")
    pub scope: Option<&'a str>,
    /// 限定 kind 子集(空 = 全部)
    pub kinds: Vec<Kind>,
    /// 限定 subsystem(精确匹配,大小写敏感)
    pub subsystem: Option<&'a str>,
    /// 是否包含 deprecated
    pub include_deprecated: bool,
}

/// 全功能检索 opts(Phase 10.12+10.13)。
/// 与 `SearchFilter` 区别:`SearchFilter` 是历史字段(纯过滤),`SearchOpts` 多带
/// `query` / `top_k` / `current_path`(影响打分)。新代码用这个;`search()` / `search_filtered()`
/// 仍然在,内部转调 `search_with_opts`。
#[derive(Debug, Clone, Default)]
pub struct SearchOpts<'a> {
    pub query: &'a str,
    pub top_k: usize,
    pub scope: Option<&'a str>,
    pub kinds: Vec<Kind>,
    pub subsystem: Option<&'a str>,
    pub include_deprecated: bool,
    /// 当前编辑文件 / 当前 cwd 子路径,用于 `applies_to` glob 加分。
    /// 不传 = 不加分。
    pub current_path: Option<&'a str>,
    /// Include notes from the observation pool. Owner listings leave them out;
    /// agent search includes them at a lower rank so they can be confirmed.
    pub include_staged: bool,
    /// Hide read-only PA profile mirror facts from the owner browser. The
    /// account/relay profile is authoritative; these rows only survive for
    /// backwards compatibility with older vaults.
    pub exclude_pa_mirrors: bool,
}

/// SQL predicate for the pre-unification PA profile mirrors: `pa-profile`
/// authored facts and the `pa_dod` / `pa_taste:*` subsystems. `substr` avoids
/// `LIKE` treating the underscore in `pa_taste` as a wildcard.
pub(crate) const PA_MIRROR_EXCLUSION: &str =
    " AND NOT (f.author = 'pa-profile' OR coalesce(f.subsystem, '') = 'pa_dod' OR substr(coalesce(f.subsystem, ''), 1, 9) = 'pa_taste:')";

/// 反链一条:谁引用了我。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Backlink {
    pub id: String,
    /// "supersedes" | "related" | "contradicts"
    pub kind: String,
    pub snippet: String,
}

/// `read_with_backlinks()` 返回的复合结构。给 GUI 详情页直接用。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FactWithBacklinks {
    pub fact: Fact,
    pub backlinks: Vec<Backlink>,
    #[serde(default)]
    pub relations: Vec<RelationSummary>,
}

/// links 表三种 kind 的常量,避免拼写打错。
const LINK_SUPERSEDES: &str = "supersedes";
const LINK_RELATED: &str = "related";
const LINK_CONTRADICTS: &str = "contradicts";

/// 一条待审提议(从 pending/ 读出)。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingFact {
    pub meta: FactMeta,
    pub body: String,
    /// agent 提议时给的"为什么提这条",仅用于 UI 展示,不进入 fact body
    pub rationale: Option<String>,
}

/// 用户审核 pending fact 的判决。
#[derive(Debug, Clone)]
pub enum Verdict {
    /// 直接通过
    Approve,
    /// 用户编辑后通过(可改 body / tags / scope / confidence + 双向链)
    EditThenApprove {
        body: Option<String>,
        tags: Option<Vec<String>>,
        scope: Option<Scope>,
        confidence: Option<f32>,
        /// Phase 10.10:approve 时由用户/LLM 助攻补的相关 fact ULID
        related: Option<Vec<String>>,
        /// Phase 10.10:与本条冲突的 fact ULID
        contradicts: Option<Vec<String>>,
        /// 2026-07+:用户编辑后的标题
        title: Option<String>,
    },
    /// 拒绝(归档,不进检索池)
    Reject { reason: String },
    /// 强拒绝(同时给 agent 强信号"以后别再写这种")
    Blacklist { reason: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReviewOutcome {
    Approved,
    Rejected,
    Blacklisted,
}

/// propose 时检测到与现有 fact 高度重复。
///
/// **2026-06 改动**:
/// - top1 字段 (`existing_id` / `similarity` / `snippet`) 保留,兼容老调用方
/// - 新增 `candidates`:返回 top-N 命中,让 agent 自己看完再决策
///   - 选择 supersedes 替换某条
///   - 选择 force=true 强制写入(确认是不同语义、误判)
///   - 放弃这条
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DuplicateInfo {
    pub pending: bool,
    /// 最相似的一条 id(向后兼容字段;= candidates[0].id)
    pub existing_id: String,
    /// 最相似的一条得分
    pub similarity: f32,
    /// 最相似的一条摘要
    pub snippet: String,
    /// **2026-06+**:相似度倒序的 top-K 候选(K ≤ 5)。
    /// agent 应基于这一组判断是真重复还是误判 —— 单看 top1 易误拦。
    #[serde(default)]
    pub candidates: Vec<DuplicateCandidate>,
}

/// `DuplicateInfo.candidates` 的元素。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DuplicateCandidate {
    pub id: String,
    pub similarity: f32,
    pub snippet: String,
    pub scope: String,
    pub tags: Vec<String>,
    /// The candidate is itself still in the observation pool.
    #[serde(default)]
    pub staged: bool,
}

/// Same rule in different words. Independent of rank, age and feedback.
const DUP_THRESHOLD: f32 = 0.75;
/// From this similarity upwards two notes share a subject without being the
/// same rule: an automatic writer links or observes instead of adding a twin.
const GRAY_THRESHOLD: f32 = 0.45;
/// `DuplicateInfo.candidates` 返回的最大条数。
const DUP_CANDIDATES_K: usize = 5;
/// 自动关联只取少量高置信候选，避免把相同关键词下的所有 fact 串成噪声图。
const AUTO_RELATED_MAX: usize = 3;
/// 无共同 tag 时要求更强的正文相似度。
const AUTO_RELATED_STRONG_THRESHOLD: f32 = 0.68;
/// 有共同 tag 时可稍微放宽正文相似度。
const AUTO_RELATED_TAG_THRESHOLD: f32 = 0.60;
/// body 最大长度;超过让 LLM 拆成多条
pub const MAX_BODY_LEN: usize = 1000;

fn select_auto_related(hits: &[SearchHit], tags: &[String]) -> Vec<String> {
    let normalized_tags: std::collections::HashSet<String> =
        tags.iter().map(|tag| tag.to_lowercase()).collect();
    hits.iter()
        .filter(|hit| {
            let has_common_tag = hit
                .tags
                .iter()
                .any(|tag| normalized_tags.contains(&tag.to_lowercase()));
            hit.score >= AUTO_RELATED_STRONG_THRESHOLD
                || (has_common_tag && hit.score >= AUTO_RELATED_TAG_THRESHOLD)
        })
        .take(AUTO_RELATED_MAX)
        .map(|hit| hit.id.clone())
        .collect()
}

pub struct MemoryStore {
    root: PathBuf,
    conn: Connection,
    metrics: Arc<MetricsLog>,
}

impl MemoryStore {
    /// 在指定目录打开 / 初始化 store,启动时跑 reconcile。
    ///
    /// **2026-06 后的目录布局**(Obsidian-compat):
    /// ```text
    /// <root>/
    ///   vault/                     ← Obsidian 在这层打开 vault
    ///     facts/<id>.md            已审核,被检索   ← source of truth
    ///     staged/<id>.md          观察池:推断类记忆二次复现或反馈后转正
    ///     pending/<id>.md          待审提议
    ///     .obsidian/               (用户加的 Obsidian 配置;reconcile 跳过)
    ///   .kode/                     ← 私有索引/能量(不进 vault,Obsidian 看不到)
    ///     index.sqlite             FTS5 索引(可重建)
    ///     budget.json              能量账本
    ///     metrics.jsonl            事件流(append-only)
    ///     archive/rejected/        被拒提议(保留,30 天清)
    ///     tmp/                     原子写暂存
    /// ```
    ///
    /// **老布局自动迁移**:若检测到旧的 `<root>/facts/` 而无 `<root>/vault/`,
    /// 一次性 mv:`facts/`→`vault/facts/` / `pending/`→`vault/pending/` /
    /// `archive/`→`.kode/archive/` / `tmp/`→`.kode/tmp/` / `index.sqlite`→`.kode/index.sqlite`。
    /// 迁移失败(中途崩)再次 open 也能续上。`budget.json` 由 `BudgetStore` 自己负责。
    pub fn open(root: impl AsRef<Path>) -> Result<Self> {
        Self::open_impl(root, true)
    }

    /// Existing index only. Never acquire the vault lock, migrate or run DDL.
    pub fn open_index_only(root: impl AsRef<Path>) -> Result<Self> {
        let root = root.as_ref().to_owned();
        let conn = Connection::open_with_flags(sqlite_path(&root), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        let metrics = Arc::new(MetricsLog::open(&root)?);
        Ok(Self { root, conn, metrics })
    }

    /// Recall accounting and migrations need a writable index. Leave full
    /// reconciliation to the long-lived vault owner.
    pub fn open_writer(root: impl AsRef<Path>) -> Result<Self> {
        Self::open_impl(root, false)
    }

    pub(crate) fn open_existing_or_init(root: &Path) -> Result<Self> {
        // A new or legacy vault needs a one-time FTS build. Existing vaults
        // must not scan every Markdown note on each disconnected call.
        if sqlite_path(root).is_file() {
            let store = Self::open_writer(root)?;
            if store.conn.query_row(
                "SELECT count(*) FROM pragma_table_info('facts_fts') WHERE name IN ('title','applies_to')",
                [], |r| r.get::<_, i64>(0),
            )? == 2 { return Ok(store); }
        }
        Self::open(root)
    }

    fn open_impl(root: impl AsRef<Path>, reconcile: bool) -> Result<Self> {
        let root = root.as_ref().to_path_buf();

        std::fs::create_dir_all(private_dir(&root))?;
        let _lock = exclusive_lock(&private_dir(&root).join("vault.lock"))?;
        Self::migrate_legacy_layout(&root)?;

        std::fs::create_dir_all(facts_dir(&root))?;
        std::fs::create_dir_all(staged_dir(&root))?;
        std::fs::create_dir_all(pending_dir(&root))?;
        std::fs::create_dir_all(archive_rejected_dir(&root))?;
        std::fs::create_dir_all(tmp_dir(&root))?;
        std::fs::create_dir_all(private_dir(&root))?;

        let db_path = sqlite_path(&root);
        let conn = Connection::open(&db_path).context("open sqlite")?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.execute_batch("PRAGMA wal_autocheckpoint=256; PRAGMA journal_size_limit=1048576;")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;

        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS facts (
                id          TEXT PRIMARY KEY,
                author      TEXT NOT NULL,
                session     TEXT,
                scope       TEXT NOT NULL,
                created     TEXT NOT NULL,
                created_ts  INTEGER NOT NULL,
                confidence  REAL NOT NULL,
                tags        TEXT NOT NULL,
                supersedes  TEXT,
                ttl_days    INTEGER,
                deprecated  INTEGER NOT NULL DEFAULT 0,
                body        TEXT NOT NULL,
                kind        TEXT NOT NULL DEFAULT 'gotcha',
                subsystem   TEXT,
                applies_to  TEXT NOT NULL DEFAULT '[]',
                paths_inferred INTEGER NOT NULL DEFAULT 0,
                links       TEXT NOT NULL DEFAULT '[]',
                title       TEXT,
                evidence    TEXT NOT NULL DEFAULT '[]',
                contributors TEXT NOT NULL DEFAULT '[]'
            );
            CREATE INDEX IF NOT EXISTS idx_facts_scope ON facts(scope, deprecated);
            CREATE INDEX IF NOT EXISTS idx_facts_created ON facts(created_ts DESC);

            -- 近 30 天召回去重:同一 session × 同一 fact 只计一次。
            -- 私有索引(可重建),`aggregate_recall_30d` 负责清掉窗口外的行。
            CREATE TABLE IF NOT EXISTS recall_seen (
                session_id TEXT NOT NULL,
                fact_id    TEXT NOT NULL,
                ts         INTEGER NOT NULL,
                PRIMARY KEY(session_id, fact_id)
            );
            CREATE INDEX IF NOT EXISTS idx_recall_seen_ts ON recall_seen(ts);
            CREATE TABLE IF NOT EXISTS auto_recall_prompts (
                session_id TEXT NOT NULL,
                query_key  TEXT NOT NULL,
                ts         INTEGER NOT NULL,
                PRIMARY KEY(session_id, query_key)
            );

            -- Phase 10.10:双向链表。每条 frontmatter 写 `related/contradicts/supersedes`,
            -- store 写入时同步同事务插入这张表;reconcile 时整表重建。
            -- 反链查询:`SELECT src_id, kind FROM links WHERE dst_id = ?`
            CREATE TABLE IF NOT EXISTS links (
                src_id TEXT NOT NULL,
                dst_id TEXT NOT NULL,
                kind   TEXT NOT NULL,
                PRIMARY KEY(src_id, dst_id, kind)
            );
            CREATE INDEX IF NOT EXISTS idx_links_dst ON links(dst_id);
            "#,
        )?;

        // 兼容 v0 schema(无 kind 等列):ALTER 加列。
        // 必须在 CREATE INDEX(kind/subsystem)之前跑,否则索引建到不存在的列上。
        let cols: Vec<String> = conn
            .prepare("PRAGMA table_info(facts)")?
            .query_map([], |r| r.get::<_, String>(1))?
            .filter_map(Result::ok)
            .collect();
        if !cols.iter().any(|c| c == "kind") {
            conn.execute(
                "ALTER TABLE facts ADD COLUMN kind TEXT NOT NULL DEFAULT 'gotcha'",
                [],
            )?;
        }
        if !cols.iter().any(|c| c == "subsystem") {
            conn.execute("ALTER TABLE facts ADD COLUMN subsystem TEXT", [])?;
        }
        if !cols.iter().any(|c| c == "applies_to") {
            conn.execute(
                "ALTER TABLE facts ADD COLUMN applies_to TEXT NOT NULL DEFAULT '[]'",
                [],
            )?;
        }
        if !cols.iter().any(|c| c == "paths_inferred") {
            conn.execute(
                "ALTER TABLE facts ADD COLUMN paths_inferred INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        if !cols.iter().any(|c| c == "links") {
            conn.execute(
                "ALTER TABLE facts ADD COLUMN links TEXT NOT NULL DEFAULT '[]'",
                [],
            )?;
        }
        // Phase 10.13:召回反馈环 + 时间衰减需要的 3 列
        if !cols.iter().any(|c| c == "recall_count_30d") {
            conn.execute(
                "ALTER TABLE facts ADD COLUMN recall_count_30d INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        if !cols.iter().any(|c| c == "recall_clicked_count_30d") {
            conn.execute(
                "ALTER TABLE facts ADD COLUMN recall_clicked_count_30d INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        if !cols.iter().any(|c| c == "source_file") {
            conn.execute("ALTER TABLE facts ADD COLUMN source_file TEXT", [])?;
        }
        if !cols.iter().any(|c| c == "last_verified_ts") {
            conn.execute("ALTER TABLE facts ADD COLUMN last_verified_ts INTEGER", [])?;
        }
        if !cols.iter().any(|c| c == "last_recalled_at") {
            conn.execute("ALTER TABLE facts ADD COLUMN last_recalled_at INTEGER", [])?;
        }
        if !cols.iter().any(|c| c == "title") {
            conn.execute("ALTER TABLE facts ADD COLUMN title TEXT", [])?;
        }
        // Reconciliation below backfills owner-only details from approved notes.
        for column in ["evidence", "contributors"] {
            if !cols.iter().any(|c| c == column) {
                conn.execute(
                    &format!("ALTER TABLE facts ADD COLUMN {column} TEXT NOT NULL DEFAULT '[]'"),
                    [],
                )?;
            }
        }
        // Admission bookkeeping. Notes that predate it were all owner-approved.
        // `facts` and `staged` notes share one index so a single search sees both.
        for (column, kind) in [
            ("review_mode", "TEXT NOT NULL DEFAULT 'reviewed'"),
            ("trigger_source", "TEXT"),
            ("topic_key", "TEXT"),
            ("staged_ts", "INTEGER"),
            ("observations", "TEXT NOT NULL DEFAULT '[]'"),
            ("auto_committed_ts", "INTEGER"),
        ] {
            if !cols.iter().any(|c| c == column) {
                conn.execute(&format!("ALTER TABLE facts ADD COLUMN {column} {kind}"), [])?;
            }
        }

        // 现在 kind/subsystem 列一定存在,可以建索引了
        conn.execute_batch(
            r#"
            CREATE INDEX IF NOT EXISTS idx_facts_kind ON facts(kind, deprecated);
            CREATE INDEX IF NOT EXISTS idx_facts_subsystem ON facts(subsystem) WHERE subsystem IS NOT NULL;
            "#,
        )?;

        let metrics = Arc::new(MetricsLog::open(&root).context("open metrics log")?);
        let mut store = Self {
            root,
            conn,
            metrics,
        };
        store.init_feedback()?;
        if reconcile {
            store.reconcile_locked()?;
            store.sweep_staged_locked()?;
        }
        Ok(store)
    }

    /// 暴露 metrics 句柄给上层(GUI / CLI)。`Arc` 让多线程克隆共享。
    pub fn metrics(&self) -> Arc<MetricsLog> {
        Arc::clone(&self.metrics)
    }

    /// 查询某条 fact 的反链(谁引用了我)。
    /// 返回顺序:先按 kind 字典序、再按 src_id ulid 时序(默认就近)。
    pub fn backlinks(&self, id: &str) -> Result<Vec<Backlink>> {
        let mut stmt = self.conn.prepare(
            "SELECT l.src_id, l.kind, COALESCE(SUBSTR(f.body, 1, 160), '')
             FROM links l LEFT JOIN facts f ON f.id = l.src_id
             WHERE l.dst_id = ?1 AND (f.deprecated IS NULL OR f.deprecated = 0)
             ORDER BY l.kind, l.src_id",
        )?;
        let rows = stmt
            .query_map(params![id], |row| {
                Ok(Backlink {
                    id: row.get(0)?,
                    kind: row.get(1)?,
                    snippet: row.get(2)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Return the effective one-hop graph around a fact. `related` and
    /// `contradicts` are symmetric at the API boundary even though only one source
    /// markdown file owns the physical edge; `supersedes` preserves direction.
    pub fn relations(&self, id: &str, limit: usize) -> Result<Vec<RelationSummary>> {
        let mut stmt = self.conn.prepare(
            "SELECT CASE WHEN l.src_id = ?1 THEN l.dst_id ELSE l.src_id END AS peer_id,
                    l.kind,
                    CASE
                      WHEN l.kind IN ('related', 'contradicts') THEN 'symmetric'
                      WHEN l.src_id = ?1 THEN 'outgoing'
                      ELSE 'incoming'
                    END AS direction,
                    f.title,
                    COALESCE(SUBSTR(f.body, 1, 160), '')
             FROM links l
             LEFT JOIN facts f ON f.id = CASE WHEN l.src_id = ?1 THEN l.dst_id ELSE l.src_id END
             WHERE (l.src_id = ?1 OR l.dst_id = ?1)
               AND (l.kind = 'supersedes' OR f.deprecated IS NULL OR f.deprecated = 0)
             ORDER BY CASE l.kind WHEN 'contradicts' THEN 0 WHEN 'supersedes' THEN 1 ELSE 2 END,
                      peer_id DESC
             LIMIT ?2",
        )?;
        let relations = stmt
            .query_map(params![id, limit.max(1) as i64], |row| {
                Ok(RelationSummary {
                    id: row.get(0)?,
                    kind: row.get(1)?,
                    direction: row.get(2)?,
                    title: row.get(3)?,
                    snippet: row.get(4)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(relations)
    }

    /// Rewrite ownership in the markdown source and keep the query index in sync.
    pub fn route_ownership(
        &mut self,
        route: impl Fn(&str, Option<&str>, &str) -> (String, String),
    ) -> Result<()> {
        let _lock = self.lock_vault()?;
        self.route_ownership_locked(route)
    }

    fn route_ownership_locked(
        &mut self,
        route: impl Fn(&str, Option<&str>, &str) -> (String, String),
    ) -> Result<()> {
        let rows = {
            let mut stmt = self
                .conn
                .prepare("SELECT id, author, session, scope FROM facts")?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, String>(3)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        for (id, author, session, scope) in rows {
            let (owner, normalized) = route(&author, session.as_deref(), &scope);
            if owner == author && normalized == scope {
                continue;
            }
            let path = self
                .resolve_fact_path(&id)
                .with_context(|| format!("fact {id} is missing during ownership migration"))?;
            let mut fact = Fact::from_markdown(&std::fs::read_to_string(&path)?)?;
            fact.meta.author = owner;
            fact.meta.scope = normalized;
            let md = self.fact_markdown(&fact)?;
            atomic_write(&tmp_path(&self.root, &id), &path, &md)?;
            self.conn.execute(
                "UPDATE facts SET author = ?1, scope = ?2 WHERE id = ?3",
                params![fact.meta.author, fact.meta.scope, id],
            )?;
        }
        for mut pending in self.list_pending()? {
            let meta = &mut pending.meta;
            let (owner, scope) = route(&meta.author, meta.session.as_deref(), &meta.scope);
            if owner == meta.author && scope == meta.scope {
                continue;
            }
            meta.author = owner;
            meta.scope = scope;
            let id = &meta.id;
            atomic_write(
                &tmp_path(&self.root, id),
                &pending_path(&self.root, id),
                &pending_to_markdown(&pending)?,
            )?;
        }
        Ok(())
    }

    /// 列待审提议(给 UI / 用户工具用,agent 不应调)。
    pub fn list_pending(&self) -> Result<Vec<PendingFact>> {
        Self::pending_in(&pending_dir(&self.root))
    }

    fn pending_in(dir: &Path) -> Result<Vec<PendingFact>> {
        let mut out = Vec::new();
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            if !entry.file_type()?.is_file() || path.extension().and_then(|s| s.to_str()) != Some("md") {
                continue;
            }
            let text = match std::fs::read_to_string(&path) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                result => result?,
            };
            if let Ok(p) = pending_from_markdown(&text) {
                if persistence::check_id(&p.meta.id).is_ok() && path == dir.join(format!("{}.md", p.meta.id)) {
                    out.push(p);
                }
            }
        }
        // 按 created 升序(老的先审)
        out.sort_by(|a, b| a.meta.created.cmp(&b.meta.created));
        Ok(out)
    }

    pub fn read_pending(&self, id: &str) -> Result<PendingFact> {
        persistence::check_id(id)?;
        let path = pending_path(&self.root, id);
        anyhow::ensure!(std::fs::symlink_metadata(&path)?.is_file(), "invalid pending file");
        let text = std::fs::read_to_string(&path)
            .with_context(|| format!("read pending {}", path.display()))?;
        let p = pending_from_markdown(&text)?;
        anyhow::ensure!(p.meta.id == id, "pending id mismatch");
        Ok(p)
    }

    /// 用户审核一条 pending。返回判决结果(给上层联动 budget 用)。
    pub fn review(&mut self, id: &str, verdict: Verdict) -> Result<ReviewOutcome> {
        let _lock = self.begin_review(id)?;
        let mut pending = self.read_pending(id)?;
        let author = pending.meta.author.clone();
        let scope = pending.meta.scope.clone();
        // Waiting in the review queue must not consume an explicit lifetime.
        // Keep the proposal timestamp as provenance and persist the owner's
        // first verification using the same clock as subsequent renewals.
        if pending.meta.ttl_days.is_some()
            && matches!(verdict, Verdict::Approve | Verdict::EditThenApprove { .. })
        {
            pending.meta.last_verified_at = Some(format_rfc3339(now_secs()));
        }

        match verdict {
            Verdict::Approve => {
                let fact = Fact {
                    meta: pending.meta,
                    body: pending.body,
                };
                self.validate_approval(&fact)?;
                self.commit_to_facts(&fact)?;
                self.retire_replaced_draft(&fact)?;
                self.record_accepted_relations(&fact);
                self.remove_pending_file(id)?;
                self.metrics.append(
                    &MetricsEvent::new(EventKind::Approve)
                        .author(&author)
                        .scope(&scope)
                        .fact_id(id),
                );
                Ok(ReviewOutcome::Approved)
            }
            Verdict::EditThenApprove {
                body,
                tags,
                scope: new_scope,
                confidence,
                related,
                contradicts,
                title: new_title,
            } => {
                let mut meta = pending.meta;
                if let Some(t) = tags {
                    meta.tags = t;
                }
                if let Some(s) = new_scope {
                    meta.scope = s.as_str();
                }
                if let Some(c) = confidence {
                    meta.confidence = c;
                }
                if let Some(r) = related {
                    meta.related = r;
                }
                if let Some(c) = contradicts {
                    meta.contradicts = c;
                }
                if let Some(t) = new_title {
                    meta.title = Some(t);
                }
                let body = body.unwrap_or(pending.body);
                let final_scope = meta.scope.clone();
                let fact = Fact { meta, body };
                self.validate_approval(&fact)?;
                self.commit_to_facts(&fact)?;
                self.retire_replaced_draft(&fact)?;
                self.record_accepted_relations(&fact);
                self.remove_pending_file(id)?;
                self.metrics.append(
                    &MetricsEvent::new(EventKind::EditThenApprove)
                        .author(&author)
                        .scope(&final_scope)
                        .fact_id(id),
                );
                Ok(ReviewOutcome::Approved)
            }
            Verdict::Reject { reason } => {
                self.archive_rejected(id, &reason, &pending)?;
                self.remove_pending_file(id)?;
                self.metrics.append(
                    &MetricsEvent::new(EventKind::Reject)
                        .author(&author)
                        .scope(&scope)
                        .fact_id(id)
                        .reason(&reason),
                );
                Ok(ReviewOutcome::Rejected)
            }
            Verdict::Blacklist { reason } => {
                self.archive_rejected(id, &format!("BLACKLIST: {}", reason), &pending)?;
                self.remove_pending_file(id)?;
                self.metrics.append(
                    &MetricsEvent::new(EventKind::Blacklist)
                        .author(&author)
                        .scope(&scope)
                        .fact_id(id)
                        .reason(&reason),
                );
                Ok(ReviewOutcome::Blacklisted)
            }
        }
    }

    /// Regenerate Obsidian links for existing approved notes without reserializing their metadata.
    pub fn refresh_obsidian_links(&self) -> Result<usize> {
        let _lock = self.lock_vault()?;
        let mut notes = std::collections::BTreeMap::new();
        for entry in std::fs::read_dir(facts_dir(&self.root))? {
            let path = entry?.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("md")
                || !std::fs::symlink_metadata(&path)?.is_file()
            {
                continue;
            }
            let markdown = std::fs::read_to_string(&path)?;
            if let Ok(fact) = Fact::from_markdown(&markdown) {
                notes.insert(fact.meta.id.clone(), (path, markdown, fact.meta));
            }
        }
        let mut updated = 0;
        for (path, markdown, meta) in notes.values() {
            let rendered = render_obsidian_links(markdown, meta, |peer| {
                obsidian_note_name(&notes.get(peer)?.0)
            });
            if rendered != *markdown && std::fs::read_to_string(path)? == *markdown {
                let temporary_id = ulid::Ulid::new().to_string();
                atomic_write(&tmp_path(&self.root, &temporary_id), path, &rendered)?;
                updated += 1;
            }
        }
        Ok(updated)
    }

    fn fact_markdown(&self, fact: &Fact) -> Result<String> {
        Ok(render_obsidian_links(
            &fact.to_markdown()?,
            &fact.meta,
            |id| obsidian_note_name(&self.resolve_fact_path(id)?),
        ))
    }

    fn record_accepted_relations(&self, fact: &Fact) {
        let count = fact.meta.related.len() + fact.meta.contradicts.len();
        if count > 0 {
            self.metrics.append(
                &MetricsEvent::new(EventKind::RelationAccepted)
                    .author(&fact.meta.author)
                    .scope(&fact.meta.scope)
                    .fact_id(&fact.meta.id)
                    .reason(format!("{count} relations accepted")),
            );
        }
    }

    pub fn record_relation_followed(&self, from_id: &str, to_id: &str) -> Result<bool> {
        let exists = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM links WHERE
               (src_id = ?1 AND dst_id = ?2) OR (src_id = ?2 AND dst_id = ?1))",
            params![from_id, to_id],
            |row| row.get::<_, bool>(0),
        )?;
        if exists {
            self.metrics.append(
                &MetricsEvent::new(EventKind::RelationFollowed)
                    .fact_id(to_id)
                    .hit_id(from_id),
            );
        }
        Ok(exists)
    }

    /// Update editable symmetric relations on an approved fact. The owning
    /// markdown remains the source of truth and the SQLite graph is rebuilt in
    /// the same commit path used by approval/reconcile.
    pub fn update_relations(
        &mut self,
        id: &str,
        mut related: Vec<String>,
        mut contradicts: Vec<String>,
    ) -> Result<()> {
        let _lock = self.lock_vault()?;
        related.retain(|peer| peer != id);
        contradicts.retain(|peer| peer != id);
        related.sort();
        related.dedup();
        contradicts.sort();
        contradicts.dedup();
        if let Some(peer) = related.iter().find(|peer| contradicts.contains(peer)) {
            anyhow::bail!("fact {peer} cannot be both related and contradicting");
        }
        for peer in related.iter().chain(contradicts.iter()) {
            self.read(peer)
                .with_context(|| format!("relation target {peer} does not exist"))?;
        }
        let mut fact = self.read(id)?;
        fact.meta.related = related;
        fact.meta.contradicts = contradicts;
        self.commit_to_facts(&fact)?;
        self.record_accepted_relations(&fact);
        Ok(())
    }

    /// A new version may replace a draft that was still waiting. The approved
    /// note already carries the rule, so the old draft leaves the queue.
    fn retire_replaced_draft(&self, fact: &Fact) -> Result<()> {
        let Some(target) = fact.meta.supersedes.as_deref() else {
            return Ok(());
        };
        if let Ok(draft) = self.read_pending(target) {
            self.archive_rejected(target, &format!("superseded by {}", fact.meta.id), &draft)?;
            self.remove_pending_file(target)?;
        }
        Ok(())
    }

    fn archive_rejected(&self, id: &str, reason: &str, pending: &PendingFact) -> Result<()> {
        let mut p = pending.clone();
        p.rationale = Some(format!(
            "{}\n[rejected: {}]",
            p.rationale.unwrap_or_default(),
            reason
        ));
        let md = pending_to_markdown(&p)?;
        let path = archive_rejected_dir(&self.root).join(format!("{}.md", id));
        atomic_write(&tmp_path(&self.root, id), &path, &md)
    }

    fn remove_pending_file(&self, id: &str) -> Result<()> {
        let path = pending_path(&self.root, id);
        if path.exists() {
            std::fs::remove_file(&path)?;
        }
        Ok(())
    }

    // ─── 检索(对 facts/,不含 pending)──────────────────────────────────

    pub fn read(&self, id: &str) -> Result<Fact> {
        let path = self.resolve_fact_path(id).with_context(|| {
            format!(
                "fact {} not found in {}",
                id,
                facts_dir(&self.root).display()
            )
        })?;
        let text = std::fs::read_to_string(&path)
            .with_context(|| format!("read fact {}", path.display()))?;
        let fact = Fact::from_markdown(&text)?;
        anyhow::ensure!(fact.meta.id == id, "fact id mismatch");
        Ok(fact)
    }

    /// 根据 id 在 facts/ 目录下找到文件(兼容 {id}.md 和 {id}-{slug}.md)。
    fn resolve_fact_path(&self, id: &str) -> Option<PathBuf> {
        persistence::check_id(id).ok()?;
        let dir = facts_dir(&self.root);
        // Obsidian can rename the complete file. Reconciliation records the
        // actual leaf name, so edits keep using that path without another scan.
        // Staged notes carry their directory in the recorded name.
        if let Ok(name) = self.conn.query_row(
            "SELECT source_file FROM facts WHERE id=?1", [id], |r| r.get::<_, String>(0),
        ) {
            // A bare leaf is an approved note, whatever Obsidian renamed it to.
            let path = match name.split_once('/') {
                Some(("staged", leaf)) if !leaf.contains('/') => staged_dir(&self.root).join(leaf),
                Some(_) => return None,
                None => dir.join(&name),
            };
            if std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file()) {
                return Some(path);
            }
        }
        [dir, staged_dir(&self.root)].into_iter().find_map(|dir| Self::scan_for_id(&dir, id))
    }

    /// Find `<id>.md` or `<id>-<slug>.md` in one directory.
    fn scan_for_id(dir: &Path, id: &str) -> Option<PathBuf> {
        let entries = std::fs::read_dir(dir).ok()?;
        for entry in entries.filter_map(|e| e.ok()) {
            if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.ends_with(".md") {
                continue;
            }
            if name == format!("{}.md", id) {
                return Some(entry.path());
            }
            if name.starts_with(id) {
                let rest = &name[id.len()..];
                if rest.starts_with('-') && rest.ends_with(".md") {
                    return Some(entry.path());
                }
            }
        }
        None
    }

    /// Phase 10.10:读 fact + 反链。给 GUI 详情页用。
    /// 反链查 `links` 表 — `read()` 不带反链是为了保留快路径。
    pub fn read_with_backlinks(&self, id: &str) -> Result<FactWithBacklinks> {
        let fact = self.read(id)?;
        let backlinks = self.backlinks(id)?;
        let relations = self.relations(id, 100)?;
        Ok(FactWithBacklinks {
            fact,
            backlinks,
            relations,
        })
    }

    /// 记录一次 agent 真实召回:同一 session × 同一 fact 只计一次,批量累加
    /// `recall_count_30d` + `last_recalled_at`,写一条带 `hit_ids` 的 `recall`
    /// metrics 事件供 30 天窗口重算。返回实际计入的 fact 数。
    ///
    /// 由 bridge 的 MCP 工具入口(`memory_search` 命中 / `memory_read`)调用;
    /// `search*` / `list_recent` / `read*` 本身仍是纯读,owner 设置页自搜不计。
    pub fn record_recall(
        &mut self,
        session_id: &str,
        ids: &[String],
        _query: Option<&str>,
        scope: Option<&str>,
    ) -> Result<usize> {
        Ok(self.record_recall_once(session_id, ids, scope, None)?.len())
    }

    /// Claim a rendered prompt and its newly seen facts in one transaction.
    /// Concurrent hooks may have selected the same rows before either wrote.
    fn record_recall_once(
        &mut self,
        session_id: &str,
        ids: &[String],
        scope: Option<&str>,
        prompt_key: Option<&str>,
    ) -> Result<Vec<String>> {
        if ids.is_empty() || session_id.is_empty() {
            return Ok(Vec::new());
        }
        let now = now_secs() as i64;
        let counted: Vec<String> = {
            let tx = self.conn.transaction()?;
            if let Some(key) = prompt_key {
                if tx.execute(
                    "INSERT OR IGNORE INTO auto_recall_prompts(session_id, query_key, ts) VALUES (?1, ?2, ?3)",
                    params![session_id, key, now],
                )? == 0 {
                    return Ok(Vec::new());
                }
            }
            let mut counted = Vec::new();
            for id in ids {
                let inserted = tx.execute(
                    "INSERT OR IGNORE INTO recall_seen(session_id, fact_id, ts) VALUES (?1, ?2, ?3)",
                    params![session_id, id, now],
                )?;
                if inserted > 0 {
                    counted.push(id.clone());
                }
            }
            // Roll back the prompt claim if another caller took all its rows.
            if counted.is_empty() {
                return Ok(counted);
            }
            let placeholders = (1..=counted.len())
                .map(|i| format!("?{}", i + 1))
                .collect::<Vec<_>>()
                .join(",");
            let mut bindings: Vec<&dyn rusqlite::ToSql> = vec![&now];
            bindings.extend(counted.iter().map(|id| id as &dyn rusqlite::ToSql));
            tx.execute(
                &format!(
                    "UPDATE facts SET recall_count_30d = recall_count_30d + 1,
                                      last_recalled_at = ?1
                     WHERE id IN ({placeholders})"
                ),
                bindings.as_slice(),
            )?;
            tx.commit()?;
            counted
        };
        let mut ev = MetricsEvent::new(EventKind::Recall)
            .session_id(session_id)
            .hit_ids(counted);
        if let Some(sc) = scope {
            ev = ev.scope(sc);
        }
        self.metrics.append(&ev);
        Ok(ev.hit_ids.unwrap_or_default())
    }

    /// Phase 10.13:用户在 GUI 点击了某条搜索结果 = 反馈"这条有用"。
    /// 1. SQLite 累加 `recall_clicked_count_30d` + 设 `last_recalled_at`(下次启动同步会重算)
    /// 2. 写 metrics(`recall_clicked`)— 后台聚合 task 也会用同一份数据
    /// 3. 不动文件
    pub fn bump_recall(&mut self, id: &str, _query: Option<&str>) -> Result<()> {
        let now = now_secs() as i64;
        // 用 max(0, +1) 保证不出现奇怪的负数;UPDATE 不存在的 id 不报错。
        self.conn.execute(
            "UPDATE facts SET recall_clicked_count_30d = recall_clicked_count_30d + 1,
                              last_recalled_at = ?2
             WHERE id = ?1",
            params![id, now],
        )?;
        let ev = MetricsEvent::new(EventKind::RecallClicked).fact_id(id);
        self.metrics.append(&ev);
        Ok(())
    }

    /// **Phase 10.13** 后台聚合:从 metrics.jsonl 读最近 30 天 `recall_clicked`
    /// 与 `recall`(hit_ids)事件,UPSERT 进 facts 表两个 30 天计数列。
    /// GUI 启动 + 每小时跑一次。返回更新的 fact 数(两列分别计)。
    pub fn aggregate_recall_30d(&mut self) -> Result<usize> {
        let clicks = self
            .metrics
            .count_recall_clicked_30d()
            .context("read recall_clicked from metrics")?;
        let recalls = self
            .metrics
            .count_recall_30d()
            .context("read recall hits from metrics")?;
        // 先把全表清 0(确保 31 天前的事件不再算),再 UPSERT
        self.conn.execute(
            "UPDATE facts SET recall_clicked_count_30d = 0, recall_count_30d = 0",
            [],
        )?;
        // 去重表与聚合窗口保持同水位,避免它无限增长。
        self.conn.execute(
            "DELETE FROM recall_seen WHERE ts < ?1",
            params![now_secs() - 30 * 24 * 3600],
        )?;
        self.conn.execute(
            "DELETE FROM auto_recall_prompts WHERE ts < ?1",
            params![now_secs() - 30 * 24 * 3600],
        )?;
        let mut updated = 0usize;
        for (id, n) in clicks {
            updated += self.conn.execute(
                "UPDATE facts SET recall_clicked_count_30d = ?2 WHERE id = ?1",
                params![id, n as i64],
            )?;
        }
        for (id, n) in recalls {
            updated += self.conn.execute(
                "UPDATE facts SET recall_count_30d = ?2 WHERE id = ?1",
                params![id, n as i64],
            )?;
        }
        // The observation pool expires whether or not anyone reopens the vault.
        self.sweep_staged()?;
        // Hourly housekeeping. Never wait on another reader to truncate the WAL.
        if let Ok(db) = Connection::open_with_flags(sqlite_path(&self.root), rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE) {
            let _ = db.busy_timeout(std::time::Duration::ZERO)
                .and_then(|_| db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)"));
        }
        Ok(updated)
    }

    pub fn search(
        &self,
        query: &str,
        scope: Option<&str>,
        top_k: usize,
        include_deprecated: bool,
    ) -> Result<Vec<SearchHit>> {
        self.search_with_opts(&SearchOpts {
            query,
            top_k,
            scope,
            include_deprecated,
            ..Default::default()
        })
    }

    /// 旧 `search_filtered` 也保留(`SearchFilter` 不带 query/top_k,内部转 SearchOpts)。
    pub fn search_filtered(
        &self,
        query: &str,
        top_k: usize,
        filter: &SearchFilter<'_>,
    ) -> Result<Vec<SearchHit>> {
        self.search_with_opts(&SearchOpts {
            query,
            top_k,
            scope: filter.scope,
            kinds: filter.kinds.clone(),
            subsystem: filter.subsystem,
            include_deprecated: filter.include_deprecated,
            current_path: None,
            include_staged: false,
            exclude_pa_mirrors: false,
        })
    }

    /// Public searches count once. Do not persist prompts, paths or error text.
    pub fn search_with_opts(&self, opts: &SearchOpts<'_>) -> Result<Vec<SearchHit>> {
        let hits = self.search_unlogged(opts)?;
        self.record_search(opts.scope, hits.len());
        Ok(hits)
    }

    fn record_search(&self, scope: Option<&str>, count: usize) {
        let mut event = MetricsEvent::new(EventKind::Search).top_k(count);
        if let Some(scope) = scope {
            event = event.scope(scope);
        }
        self.metrics.append(&event);
    }

    pub fn list_recent(&self, scope: Option<&str>, since_hours: u64) -> Result<Vec<SearchHit>> {
        self.recent(scope, since_hours, false, false, 100)
    }

    pub(crate) fn list_active_recent(
        &self,
        scope: Option<&str>,
        since_hours: u64,
    ) -> Result<Vec<SearchHit>> {
        self.recent(scope, since_hours, true, false, 100)
    }

    fn recent(
        &self,
        scope: Option<&str>,
        since_hours: u64,
        active_only: bool,
        exclude_pa_mirrors: bool,
        limit: usize,
    ) -> Result<Vec<SearchHit>> {
        let cutoff = now_secs().saturating_sub(since_hours.saturating_mul(3600));
        let mut sql = String::from(
            "SELECT id, author, scope, created, confidence, tags, body, kind, subsystem, title,
                    recall_count_30d
             FROM facts f WHERE f.created_ts >= ? AND f.deprecated = 0 AND f.review_mode <> 'staged'",
        );
        let mut args = vec![rusqlite::types::Value::Integer(cutoff as i64)];
        if exclude_pa_mirrors {
            sql.push_str(PA_MIRROR_EXCLUSION);
        }
        if let Some(scope) = scope {
            sql.push_str(" AND f.scope = ?");
            args.push(scope.to_owned().into());
        }
        if active_only {
            sql.push_str(retrieval::ACTIVE_TTL);
        }
        sql.push_str(" ORDER BY f.created_ts DESC, f.id DESC LIMIT ?");
        args.push((limit as i64).into());
        let mut stmt = self.conn.prepare_cached(&sql)?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(args), |row| {
                let tags_json: String = row.get(5)?;
                let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
                let body: String = row.get(6)?;
                Ok(SearchHit {
                    id: row.get(0)?,
                    author: row.get(1)?,
                    scope: row.get(2)?,
                    created: row.get(3)?,
                    confidence: row.get(4)?,
                    tags,
                    snippet: snippet_of(&body, "", MEMORY_SNIPPET_BYTES),
                    score: 1.0,
                    kind: row.get(7)?,
                    subsystem: row.get(8)?,
                    title: row.get(9)?,
                    recall_count: row.get(10)?,
                    relations: vec![],
                    staged: false,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// 列出所有非 deprecated fact 出现过的 distinct scope(字典序)。
    /// GUI Browse 面板用它构建「按项目过滤」下拉。
    pub fn distinct_scopes(&self) -> Result<Vec<String>> {
        let mut stmt = self
            .conn
            .prepare("SELECT DISTINCT scope FROM facts WHERE deprecated = 0 AND review_mode <> 'staged' ORDER BY scope")?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn count(&self) -> Result<i64> {
        let n: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM facts", [], |row| row.get(0))?;
        Ok(n)
    }

    /// (Owner-visible, total) in one covering-index scan. Expired facts
    /// remain visible to the owner for renewal, just as in browse_facts.
    pub fn fact_counts(&self) -> Result<(i64, i64)> {
        Ok(self.conn.query_row(
            &format!(
                "SELECT COUNT(*) FILTER (WHERE deprecated = 0 AND review_mode <> 'staged'),
                        COUNT(*) FILTER (WHERE review_mode <> 'staged') FROM facts f
                 WHERE 1 = 1 {PA_MIRROR_EXCLUSION}"
            ),
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?)
    }

    /// Exact scope counts for the owner, independent of the browser page limit.
    pub fn fact_counts_in_scope(&self, scope: &str) -> Result<(i64, i64)> {
        Ok(self.conn.query_row(
            &format!(
                "SELECT COUNT(*) FILTER (WHERE deprecated = 0 AND review_mode <> 'staged'),
                        COUNT(*) FILTER (WHERE review_mode <> 'staged') FROM facts f
                 WHERE scope = ?1 {PA_MIRROR_EXCLUSION}"
            ),
            [scope],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?)
    }

    pub fn count_pending(&self) -> Result<usize> {
        let dir = pending_dir(&self.root);
        let mut n = 0;
        for entry in std::fs::read_dir(&dir)? {
            let p = entry?.path();
            if p.extension().and_then(|s| s.to_str()) == Some("md") {
                n += 1;
            }
        }
        Ok(n)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// **测试专用**:绕过 propose+review 直接落入 facts/。
    /// 仅用于 baseline 数据集 / 集成测试种子,**生产代码勿调**。
    #[doc(hidden)]
    pub fn write_for_test(
        &mut self,
        author: &str,
        session: Option<&str>,
        scope: Scope,
        body: &str,
        tags: Vec<String>,
        confidence: Option<f32>,
    ) -> Result<String> {
        self.write_for_test_full(
            author,
            session,
            scope,
            body,
            tags,
            confidence,
            Kind::default(),
            None,
            vec![],
            vec![],
        )
    }

    /// **测试专用**:全字段版本(带 kind / subsystem / applies_to / links)。
    #[doc(hidden)]
    #[allow(clippy::too_many_arguments)]
    pub fn write_for_test_full(
        &mut self,
        author: &str,
        session: Option<&str>,
        scope: Scope,
        body: &str,
        tags: Vec<String>,
        confidence: Option<f32>,
        kind: Kind,
        subsystem: Option<String>,
        applies_to: Vec<String>,
        links: Vec<String>,
    ) -> Result<String> {
        let id = ulid::Ulid::new().to_string();
        let now = now_secs();
        let fact = Fact {
            meta: FactMeta {
                id: id.clone(),
                author: author.to_string(),
                session: session.map(String::from),
                scope: scope.as_str(),
                created: format_rfc3339(now),
                confidence: confidence.unwrap_or(0.8),
                tags,
                title: None,
                supersedes: None,
                ttl_days: None,
                deprecated: false,
                host_local: false,
                kind,
                subsystem,
                applies_to,
                paths_inferred: false,
                links,
                related: vec![],
                contradicts: vec![],
                tried: None,
                failed_because: None,
                use_instead: None,
                evidence: vec![],
                contributors: vec![],
                last_verified_at: None,
                verified_by: vec![],
                review_mode: ReviewMode::Reviewed,
                trigger_source: None,
                topic_key: None,
                quote: None,
                observations: vec![],
                staged_at: None,
                auto_committed_at: None,
            },
            body: body.to_string(),
        };
        self.commit_to_facts(&fact)?;
        Ok(id)
    }
}

/// Where a proposal went. Every variant except `BodyTooLong` is a decision the
/// vault already made; callers only settle the budget and report it.
#[derive(Debug, PartialEq)]
pub enum ProposeResult {
    /// Waiting in `pending/` for the owner (Tier 3).
    Accepted {
        id: String,
    },
    /// Written to `facts/` from the user's own words (Tier 1).
    AutoCommitted {
        id: String,
    },
    /// Written to `staged/` for observation (Tier 2).
    Staged {
        id: String,
    },
    /// A staged note this proposal confirmed from a second conversation.
    Promoted {
        id: String,
    },
    /// The rule already existed; only evidence was added to `id`.
    Merged {
        id: String,
    },
    Duplicate(DuplicateInfo),
    /// Tier 0: nothing was stored.
    Excluded {
        reason: String,
    },
    BodyTooLong {
        len: usize,
        max: usize,
    },
}

// ─── 路径布局 helpers(2026-06 Obsidian-compat 后) ─────────────────────────
//
// vault/   = Obsidian 看到的部分(facts + pending + 用户笔记)
// .kode/   = 私有索引/能量/archive/tmp(Obsidian 用 .gitignore 风格隐藏)
//
// 加新路径时:**一律走这些 helper**,不要散写 root.join(...)。

pub(crate) fn vault_dir(root: &Path) -> PathBuf {
    root.join("vault")
}

pub fn private_dir(root: &Path) -> PathBuf {
    root.join(".kode")
}

pub(crate) fn facts_dir(root: &Path) -> PathBuf {
    vault_dir(root).join("facts")
}

pub(crate) fn pending_dir(root: &Path) -> PathBuf {
    vault_dir(root).join("pending")
}

/// Notes waiting for a second sighting. Not approved, not pending review.
pub(crate) fn staged_dir(root: &Path) -> PathBuf {
    vault_dir(root).join("staged")
}

fn obsidian_note_name(path: &Path) -> Option<String> {
    let name = path.file_stem()?.to_str()?;
    (!name.contains(['[', ']', '|', '#', '^', '\n', '\r'])).then(|| name.to_owned())
}

pub(crate) fn fact_path(root: &Path, id: &str, title: Option<&str>) -> PathBuf {
    let slug = crate::fact::slug_from_title(title);
    if slug.is_empty() {
        facts_dir(root).join(format!("{}.md", id))
    } else {
        facts_dir(root).join(format!("{}-{}.md", id, slug))
    }
}

pub const MEMORY_TITLE_CHARS: usize = 48;
const MEMORY_SNIPPET_BYTES: usize = 120;

pub fn short_memory_title(title: &str) -> String {
    let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
    let Some((end, _)) = title.char_indices().nth(MEMORY_TITLE_CHARS) else {
        return title;
    };
    link_safe_prefix(&title, end).trim_end().to_owned()
}

fn normalize_or_derive_title(
    title: Option<String>,
    tags: &[String],
    kind: Option<Kind>,
    body: &str,
) -> Option<String> {
    if let Some(t) = title
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        return Some(short_memory_title(&t));
    }

    let tag_words: Vec<String> = tags
        .iter()
        .filter_map(|tag| ascii_title_token(tag))
        .take(4)
        .collect();
    if !tag_words.is_empty() {
        return Some(short_memory_title(&tag_words.join(" ")));
    }

    let body_words: Vec<String> = body
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter_map(ascii_title_token)
        .take(6)
        .collect();
    if !body_words.is_empty() {
        return Some(short_memory_title(&body_words.join(" ")));
    }

    kind.map(|k| k.as_str().replace('_', " "))
}

fn ascii_title_token(s: &str) -> Option<String> {
    let token = s
        .trim_matches(|c: char| !c.is_ascii_alphanumeric())
        .to_ascii_lowercase();
    if token.is_empty() {
        None
    } else {
        Some(token)
    }
}

pub(crate) fn pending_path(root: &Path, id: &str) -> PathBuf {
    pending_dir(root).join(format!("{}.md", id))
}

pub(crate) fn tmp_dir(root: &Path) -> PathBuf {
    private_dir(root).join("tmp")
}

pub(crate) fn tmp_path(root: &Path, id: &str) -> PathBuf {
    tmp_dir(root).join(format!("{}.md.tmp", id))
}

pub(crate) fn archive_rejected_dir(root: &Path) -> PathBuf {
    private_dir(root).join("archive").join("rejected")
}

pub(crate) fn archive_staged_dir(root: &Path) -> PathBuf {
    private_dir(root).join("archive").join("staged")
}

pub(crate) fn sqlite_path(root: &Path) -> PathBuf {
    private_dir(root).join("index.sqlite")
}

impl MemoryStore {
    /// 检测老布局(`<root>/facts/`)且无新布局(`<root>/vault/`)→ 一次性迁移。
    /// 幂等:中途崩溃后再次 open 也能继续。
    fn migrate_legacy_layout(root: &Path) -> Result<()> {
        let new_vault = vault_dir(root);
        let old_facts = root.join("facts");
        let old_pending = root.join("pending");
        let old_archive = root.join("archive");
        let old_tmp = root.join("tmp");
        let old_sqlite = root.join("index.sqlite");
        let old_sqlite_wal = root.join("index.sqlite-wal");
        let old_sqlite_shm = root.join("index.sqlite-shm");
        let old_budget = root.join("budget.json");

        // 触发条件:老 facts 存在 & 新 vault 不存在
        if !old_facts.exists() || new_vault.exists() {
            return Ok(());
        }

        tracing::info!(
            "kode-memory: migrating legacy layout at {} -> vault/ + .kode/",
            root.display()
        );

        std::fs::create_dir_all(&new_vault).context("create vault/")?;
        let new_priv = private_dir(root);
        std::fs::create_dir_all(&new_priv).context("create .kode/")?;

        // 单个 rename 失败要直接 bail —— 半迁移状态比不迁更差
        let move_dir = |from: &Path, to: &Path| -> Result<()> {
            if from.exists() {
                std::fs::rename(from, to)
                    .with_context(|| format!("mv {} -> {}", from.display(), to.display()))?;
            }
            Ok(())
        };

        move_dir(&old_facts, &new_vault.join("facts"))?;
        move_dir(&old_pending, &new_vault.join("pending"))?;
        move_dir(&old_archive, &new_priv.join("archive"))?;
        move_dir(&old_tmp, &new_priv.join("tmp"))?;
        move_dir(&old_sqlite, &new_priv.join("index.sqlite"))?;
        move_dir(&old_sqlite_wal, &new_priv.join("index.sqlite-wal"))?;
        move_dir(&old_sqlite_shm, &new_priv.join("index.sqlite-shm"))?;
        move_dir(&old_budget, &new_priv.join("budget.json"))?;

        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PendingFrontmatter {
    #[serde(flatten)]
    meta: FactMeta,
    #[serde(default)]
    rationale: Option<String>,
}

fn pending_to_markdown(p: &PendingFact) -> Result<String> {
    let fm = PendingFrontmatter {
        meta: p.meta.clone(),
        rationale: p.rationale.clone(),
    };
    let yaml = serde_yaml::to_string(&fm)?;
    Ok(format!("---\n{}---\n{}\n", yaml, p.body.trim_end()))
}

fn pending_from_markdown(text: &str) -> Result<PendingFact> {
    // 复用 Fact::from_markdown 的 splitter,但反序列化用 PendingFrontmatter
    let text = text.trim_start();
    let rest = text
        .strip_prefix("---\n")
        .or_else(|| text.strip_prefix("---\r\n"))
        .ok_or_else(|| anyhow::anyhow!("pending: missing frontmatter opener"))?;
    let mut idx = 0;
    let (yaml, body) = loop {
        let line_end = rest[idx..]
            .find('\n')
            .map(|p| idx + p + 1)
            .unwrap_or(rest.len());
        let line = &rest[idx..line_end];
        let trimmed = line.trim_end_matches(['\n', '\r']);
        if trimmed == "---" {
            break (&rest[..idx], &rest[line_end..]);
        }
        if line_end == rest.len() {
            return Err(anyhow::anyhow!("pending: missing frontmatter closer"));
        }
        idx = line_end;
    };
    let fm: PendingFrontmatter = serde_yaml::from_str(yaml)?;
    Ok(PendingFact {
        meta: fm.meta,
        body: body.trim().to_string(),
        rationale: fm.rationale,
    })
}

// ─── 原子写助手 ───────────────────────────────────────────────────────────

pub(crate) fn atomic_write(tmp: &Path, final_path: &Path, content: &str) -> Result<()> {
    use std::io::Write;
    let mut f =
        std::fs::File::create(tmp).with_context(|| format!("create tmp {}", tmp.display()))?;
    f.write_all(content.as_bytes())?;
    f.sync_all()?;
    drop(f);
    std::fs::rename(tmp, final_path).context("rename tmp -> final")?;
    Ok(())
}

#[path = "auto_recall.rs"]
mod auto_recall;
pub use auto_recall::{
    active_paths, auto_recall_for_prompt, auto_recall_text, startup_snapshot_ids, AUTO_RECALL_MAX_ITEMS,
    AUTO_RECALL_MIN_SCORE,
};

#[path = "migration.rs"]
mod migration;
pub use migration::{
    backfill_metadata, derive_path_metadata, migrate_scopes, MetadataBackfill, MigrationReport,
    ScopeAlias,
};

#[path = "retrieval.rs"]
mod retrieval;

fn open_wikilink(prefix: &str) -> Option<usize> {
    let open = prefix.rfind("[[")?;
    prefix.rfind("]]").is_none_or(|close| open > close).then_some(open)
}

fn link_safe_prefix(text: &str, end: usize) -> &str {
    let prefix = &text[..end];
    if let Some(open) = open_wikilink(prefix) {
        return &prefix[..open];
    }
    if prefix.ends_with('[') && text[end..].starts_with('[') {
        return &prefix[..prefix.len() - 1];
    }
    prefix
}

fn snippet_of(body: &str, query: &str, max_bytes: usize) -> String {
    let anchor = if query.is_empty() {
        0
    } else {
        body.to_lowercase().find(&query.to_lowercase()).unwrap_or(0)
    };
    let start = floor_char_boundary(body, anchor.min(body.len()).saturating_sub(24));
    let start = open_wikilink(&body[..start]).unwrap_or(start);
    let excerpt = &body[start..];
    let end = floor_char_boundary(excerpt, max_bytes.min(excerpt.len()));
    link_safe_prefix(excerpt, end).trim_end().to_owned()
}

fn floor_char_boundary(s: &str, mut idx: usize) -> usize {
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx.min(s.len())
}

/// 规范化 body 用于完全重复检测:
/// - 去首尾空白
/// - 折叠所有连续空白(含中文全角)为单个空格
/// - lowercase
fn normalize_body(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut last_was_space = false;
    for ch in s.trim().chars() {
        if ch.is_whitespace() || ch == '\u{3000}' {
            if !last_was_space {
                out.push(' ');
                last_was_space = true;
            }
        } else {
            for c in ch.to_lowercase() {
                out.push(c);
            }
            last_was_space = false;
        }
    }
    out
}

// ─── 时间助手(避免引 chrono)──────────────────────────────────────────────

pub(crate) fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn format_rfc3339(secs: u64) -> String {
    let days_since_epoch = (secs / 86400) as i64;
    let s = secs % 86400;
    let h = s / 3600;
    let m = (s % 3600) / 60;
    let sec = s % 60;
    let (y, mo, d) = ymd_from_days(days_since_epoch);
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z", y, mo, d, h, m, sec)
}

fn ymd_from_days(mut days: i64) -> (i32, u32, u32) {
    days += 719468;
    let era = if days >= 0 { days } else { days - 146096 } / 146097;
    let doe = (days - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = if m <= 2 { y + 1 } else { y };
    (y as i32, m, d)
}

fn parse_rfc3339_secs(s: &str) -> Option<u64> {
    // 极简:期望 "YYYY-MM-DDTHH:MM:SSZ"
    if s.len() < 20 || !s.ends_with('Z') {
        return None;
    }
    let y: i32 = s.get(0..4)?.parse().ok()?;
    let mo: u32 = s.get(5..7)?.parse().ok()?;
    let d: u32 = s.get(8..10)?.parse().ok()?;
    let h: u32 = s.get(11..13)?.parse().ok()?;
    let mi: u32 = s.get(14..16)?.parse().ok()?;
    let se: u32 = s.get(17..19)?.parse().ok()?;
    let days = days_from_ymd(y, mo, d)?;
    Some((days as u64) * 86400 + (h * 3600 + mi * 60 + se) as u64)
}

fn days_from_ymd(y: i32, m: u32, d: u32) -> Option<i64> {
    if m < 1 || m > 12 || d < 1 {
        return None;
    }
    let y = if m <= 2 { y as i64 - 1 } else { y as i64 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let mp = if m > 2 { m - 3 } else { m + 9 } as u64;
    let doy = (153 * mp + 2) / 5 + (d as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146097 + doe as i64 - 719468)
}

// ─── 单测 ───────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests;


#[cfg(test)]
#[test]
fn compact_memory_text_preserves_utf8_and_complete_links() {
    assert_eq!(short_memory_title(&"掌".repeat(60)), "掌".repeat(MEMORY_TITLE_CHARS));
    assert_eq!(snippet_of("Rule [[some-long-name]]", "", 14), "Rule");
    assert_eq!(snippet_of("Rule [[some-long-name]]", "", 30), "Rule [[some-long-name]]");
    assert!(snippet_of(&"掌".repeat(100), "掌掌", MEMORY_SNIPPET_BYTES).len() <= MEMORY_SNIPPET_BYTES);
}
