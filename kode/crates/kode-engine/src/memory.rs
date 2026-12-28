//! M4:GUI memory review queue —— 给前端按 Cmd+Shift+M 打开的待审面板撑后端。
//!
//! 设计要点:
//!
//! 1. **共享 root**:默认 `~/.kode-memory`,可被 env `KODE_MEMORY_ROOT` 覆盖。
//!    与 `kode-memory` CLI / MCP 子进程是同一份数据,所以 agent 在另一个进程
//!    里 propose,这边 GUI 即时能看到。
//!
//! 2. **MemoryStore 串行**:整个 store 塞进 `tokio::sync::Mutex`,所有 review /
//!    propose / list 命令都拿一次锁。这是 `kode-memory` 当前的并发模型 ——
//!    `propose` 重复检测 + `commit_to_facts` 内部用 SQLite transaction,本身
//!    就要求单写者。
//!
//! 3. **后台 watcher**:监听 vault/pending 文件变化并定期校准待审数量。
//!
//! 4. **能量账本同步**:review 路径走完(approve / reject / blacklist)后
//!    同事务给作者扣/加能量,前端读到的 budget 数永远跟 review 状态对齐。
//!    (这条遵循 CLAUDE.md "能量点变化必须事件驱动,不要批量/异步"。)

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use kode_memory::{
    budget::{approve_refund, BudgetStore, COST_PROPOSE, PENALTY_BLACKLIST, PENALTY_REJECT},
    git_sync,
    store::{
        Backlink, FactWithBacklinks, PendingFact, RelationSummary, ReviewOutcome, SearchHit,
        SearchOpts, Verdict,
    },
    Fact, Kind, MemoryStore, Scope,
};
use serde::{Deserialize, Serialize};
use crate::host::{AppHandle, State};
use tokio::sync::Mutex;

/// 解析 memory root —— 与 `kode-memory/bin/cli.rs::resolve_root` 同语义。
/// env > 默认 `~/.kode-memory`。失败时 fallback 到当前目录下 `.kode-memory`,
/// 这样开发期没设 $HOME 也不会 panic。
pub fn resolve_memory_root() -> PathBuf {
    if let Ok(p) = std::env::var("KODE_MEMORY_ROOT") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    if let Some(home) = dirs::home_dir() {
        return home.join(".kode-memory");
    }
    PathBuf::from(".kode-memory")
}

/// 后端持有的 memory 状态:store + budget,各自一把锁(并发审两条不会互相挡死)。
/// AppState 里以 `Arc<MemoryHandle>` 形式传。
pub struct MemoryHandle {
    pub root: PathBuf,
    pub store: Mutex<MemoryStore>,
    pub budget: Mutex<BudgetStore>,
    /// metrics summary 30s 缓存。hover 卡片每次 hover 都重算太浪费,
    /// 实测 aggregate_7d 在中等量级下 < 5ms,但用户连续 hover 多次仍想短路一下。
    pub metrics_cache: Mutex<Option<(Instant, MetricsSummaryDto)>>,
}

impl MemoryHandle {
    pub fn open() -> Result<Arc<Self>> {
        let root = resolve_memory_root();
        std::fs::create_dir_all(&root)
            .with_context(|| format!("create memory root {}", root.display()))?;
        let store = MemoryStore::open(&root).context("open MemoryStore")?;
        let budget = BudgetStore::open(&root).context("open BudgetStore")?;
        Ok(Arc::new(Self {
            root,
            store: Mutex::new(store),
            budget: Mutex::new(budget),
            metrics_cache: Mutex::new(None),
        }))
    }
}

// ============== 前端 DTO ==============

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingDto {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub evidence: Vec<String>,
    #[serde(default)]
    pub contributors: Vec<String>,
    #[serde(default)]
    pub applies_to: Vec<String>,
    pub ttl_days: Option<u32>,
    pub superseded_body: Option<String>,
    pub id: String,
    pub author: String,
    pub session: Option<String>,
    pub scope: String,
    pub created: String,
    pub confidence: f32,
    pub tags: Vec<String>,
    pub kind: String,
    pub subsystem: Option<String>,
    pub supersedes: Option<String>,
    #[serde(default)]
    pub related: Vec<String>,
    #[serde(default)]
    pub contradicts: Vec<String>,
    pub body: String,
    pub rationale: Option<String>,
    /// 当前作者剩余能量(approve/reject 之后会变;前端展示 "agent 还剩 X 点")
    pub author_energy: f32,
}

impl PendingDto {
    pub fn new(p: PendingFact, energy: f32) -> Self {
        Self {
            title: p.meta.title.as_deref().map(kode_memory::store::short_memory_title),
            evidence: p.meta.evidence,
            contributors: p.meta.contributors,
            applies_to: p.meta.applies_to,
            ttl_days: p.meta.ttl_days,
            superseded_body: None,
            id: p.meta.id,
            author: p.meta.author,
            session: p.meta.session,
            scope: p.meta.scope,
            created: p.meta.created,
            confidence: p.meta.confidence,
            tags: p.meta.tags,
            kind: p.meta.kind.as_str().to_string(),
            subsystem: p.meta.subsystem,
            supersedes: p.meta.supersedes,
            related: p.meta.related,
            contradicts: p.meta.contradicts,
            body: p.body,
            rationale: p.rationale,
            author_energy: energy,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct MemoryStats {
    pub pending: usize,
    pub facts: i64,
    pub root: String,
}

/// 用户在 GUI 里下达的判决。
/// 与 `kode_memory::Verdict` 语义一一对应,中间 DTO 是为了避免 enum tagged 序列化
/// 直接暴露 internal 类型给前端。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum VerdictDto {
    Approve,
    EditThenApprove {
        body: Option<String>,
        tags: Option<Vec<String>>,
        scope: Option<String>,
        confidence: Option<f32>,
        /// Phase 10.10:edit-then-approve 时由 RelatedFactPicker 收集的 related ULID
        #[serde(default)]
        related: Option<Vec<String>>,
        #[serde(default)]
        contradicts: Option<Vec<String>>,
        /// 2026-07+:编辑后的标题
        #[serde(default)]
        title: Option<String>,
    },
    Reject {
        reason: String,
    },
    Blacklist {
        reason: String,
    },
}

impl VerdictDto {
    pub fn into_verdict(self) -> Result<Verdict> {
        Ok(match self {
            VerdictDto::Approve => Verdict::Approve,
            VerdictDto::EditThenApprove {
                body,
                tags,
                scope,
                confidence,
                related,
                contradicts,
                title,
            } => Verdict::EditThenApprove {
                body,
                tags,
                scope: scope.map(|s| Scope::parse(&s)).transpose()?,
                confidence,
                related,
                contradicts,
                title,
            },
            VerdictDto::Reject { reason } => Verdict::Reject { reason },
            VerdictDto::Blacklist { reason } => Verdict::Blacklist { reason },
        })
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ReviewResult {
    pub outcome: String, // "approved" / "rejected" / "blacklisted"
    pub author_energy: f32,
    pub remaining_pending: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct FactDto {
    pub evidence: Vec<String>,
    pub contributors: Vec<String>,
    pub ttl_days: Option<u32>,
    pub id: String,
    pub author: String,
    pub scope: String,
    pub kind: String,
    pub subsystem: Option<String>,
    pub created: String,
    pub confidence: f32,
    pub tags: Vec<String>,
    pub deprecated: bool,
    pub body: String,
    /// Phase 10.10:链字段(给详情页直接显示)
    pub supersedes: Option<String>,
    pub related: Vec<String>,
    pub contradicts: Vec<String>,
    pub applies_to: Vec<String>,
    /// Phase 10.11 dead_end 字段(只在 kind == "dead_end" 时有意义)
    pub tried: Option<String>,
    pub failed_because: Option<String>,
    pub use_instead: Option<String>,
}

impl FactDto {
    fn from(f: Fact) -> Self {
        let body = if f.meta.deprecated {
            String::new()
        } else {
            f.body
        };
        Self {
            evidence: f.meta.evidence,
            contributors: f.meta.contributors,
            ttl_days: f.meta.ttl_days,
            id: f.meta.id,
            author: f.meta.author,
            scope: f.meta.scope,
            kind: f.meta.kind.as_str().to_string(),
            subsystem: f.meta.subsystem,
            created: f.meta.created,
            confidence: f.meta.confidence,
            tags: f.meta.tags,
            deprecated: f.meta.deprecated,
            body,
            supersedes: f.meta.supersedes,
            related: f.meta.related,
            contradicts: f.meta.contradicts,
            applies_to: f.meta.applies_to,
            tried: f.meta.tried,
            failed_because: f.meta.failed_because,
            use_instead: f.meta.use_instead,
        }
    }
}

// ============== Phase 10.9-13 新 DTO ==============

#[derive(Debug, Clone, Serialize)]
pub struct SearchHitDto {
    pub health: kode_memory::FactHealth,
    pub recall_count: i64,
    pub id: String,
    pub author: String,
    pub scope: String,
    pub kind: String,
    pub subsystem: Option<String>,
    pub created: String,
    pub confidence: f32,
    pub tags: Vec<String>,
    pub title: Option<String>,
    pub snippet: String,
    pub body: String,
    pub score: f32,
    pub relations: Vec<RelationSummary>,
}

fn search_hit_to_dto(store: &MemoryStore, hit: SearchHit) -> SearchHitDto {
    let body = store
        .read(&hit.id)
        .map(|fact| fact.body)
        .unwrap_or_else(|_| hit.snippet.clone());

    SearchHitDto {
        health: store.fact_health(&hit.id).unwrap_or_default(),
        recall_count: hit.recall_count,
        id: hit.id,
        author: hit.author,
        scope: hit.scope,
        kind: hit.kind,
        subsystem: hit.subsystem,
        created: hit.created,
        confidence: hit.confidence,
        tags: hit.tags,
        title: hit.title,
        snippet: hit.snippet,
        body,
        score: hit.score,
        relations: hit.relations,
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct BacklinkDto {
    pub id: String,
    pub kind: String,
    pub snippet: String,
}

impl From<Backlink> for BacklinkDto {
    fn from(b: Backlink) -> Self {
        Self {
            id: b.id,
            kind: b.kind,
            snippet: b.snippet,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct FactWithBacklinksDto {
    pub health: kode_memory::FactHealth,
    pub fact: FactDto,
    pub backlinks: Vec<BacklinkDto>,
    pub relations: Vec<RelationSummary>,
}

impl From<FactWithBacklinks> for FactWithBacklinksDto {
    fn from(f: FactWithBacklinks) -> Self {
        Self {
            health: Default::default(),
            fact: FactDto::from(f.fact),
            backlinks: f.backlinks.into_iter().map(BacklinkDto::from).collect(),
            relations: f.relations,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct EnergyEntryDto {
    pub author: String,
    pub energy: f32,
    pub max: f32,
}

#[derive(Debug, Clone, Serialize)]
pub struct AuthorAcceptDto {
    pub author: String,
    pub accepts: u64,
    pub total_reviews: u64,
    pub rate: Option<f32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MetricsSummaryDto {
    /// 今日(UTC 0 点至今)的 propose 总数
    pub today_proposes: u64,
    /// 7 天总接受率(approve+edit-then-approve / 所有 review),无数据为 None
    pub accept_rate_7d: Option<f32>,
    /// 7 天 review 总数(给 hover 卡片显示分母信心)
    pub total_reviews_7d: u64,
    pub relation_suggested_7d: u64,
    pub relation_accepted_7d: u64,
    pub relation_followed_7d: u64,
    /// Traversals per accepted relation-bearing change. This is a usage signal,
    /// not a unique-user conversion rate, and may exceed 1 with repeat visits.
    pub relation_usage_7d: Option<f32>,
    /// 按 author 分组(字典序)
    pub by_author: Vec<AuthorAcceptDto>,
    /// 各 author 当前能量(已 refill)
    pub energy_by_author: Vec<EnergyEntryDto>,
}

// ============== Tauri commands ==============

/// 拉一次 pending 列表 + 全局统计。前端打开面板时和事件刷新时调用。
pub async fn memory_list_pending(
    handle: State<Arc<MemoryHandle>>,
) -> Result<Vec<PendingDto>, String> {
    let h = handle.inner().clone();
    let pending = {
        let store = h.store.lock().await;
        store.list_pending().map_err(err_to_string)?.into_iter().map(|p| {
            let original = p.meta.supersedes.as_deref()
                .and_then(|id| store.read(id).ok()).map(|f| f.body);
            (p, original)
        }).collect::<Vec<_>>()
    };
    let mut budget = h.budget.lock().await;
    let out = pending
        .into_iter()
        .map(|(p, original)| {
            let energy = budget.current_energy(&p.meta.author);
            let mut dto = PendingDto::new(p, energy);
            dto.superseded_body = original;
            dto
        })
        .collect();
    Ok(out)
}

pub async fn memory_stats(handle: State<Arc<MemoryHandle>>) -> Result<MemoryStats, String> {
    let h = handle.inner().clone();
    let store = h.store.lock().await;
    let pending = store.count_pending().map_err(err_to_string)?;
    let facts = store.count().map_err(err_to_string)?;
    Ok(MemoryStats {
        pending,
        facts,
        root: h.root.display().to_string(),
    })
}

/// 审一条 pending。同事务联动 budget(approve 全额退还 / reject 额外 -0.5 / blacklist 额外 -2.0)。
pub async fn memory_review(
    handle: State<Arc<MemoryHandle>>,
    app: AppHandle,
    id: String,
    verdict: VerdictDto,
) -> Result<ReviewResult, String> {
    let h = handle.inner().clone();
    let v = verdict.into_verdict().map_err(err_to_string)?;
    let (outcome, author, trigger_source) = {
        let mut store = h.store.lock().await;
        // 先读 pending 拿 author(review 后 pending 文件就被移走了)
        let p = store.read_pending(&id).map_err(err_to_string)?;
        let author = p.meta.author.clone();
        let trigger_source = p.meta.trigger_source.clone();
        let outcome = store.review(&id, v).map_err(err_to_string)?;
        (outcome, author, trigger_source)
    };
    let energy = {
        let mut budget = h.budget.lock().await;
        match outcome {
            ReviewOutcome::Approved => {
                let _ = budget.add(&author, approve_refund(trigger_source.as_deref()));
            }
            ReviewOutcome::Rejected => {
                let _ = budget.penalize(&author, PENALTY_REJECT);
            }
            ReviewOutcome::Blacklisted => {
                let _ = budget.penalize(&author, PENALTY_BLACKLIST);
            }
        }
        budget.current_energy(&author)
    };
    let remaining = {
        let store = h.store.lock().await;
        store.count_pending().map_err(err_to_string)?
    };
    // 让 sidebar/状态栏立刻刷新 — watcher 1.5s 才下次轮询,review 高频时太慢
    let _ = app.emit("memory-pending", remaining as u64);

    // best-effort git sync:approve 后异步 push(不阻塞前端返回)
    if matches!(outcome, ReviewOutcome::Approved) {
        let h2 = h.clone();
        let id2 = id.clone();
        crate::runtime::spawn_blocking(move || {
            if git_sync::is_enabled(&h2.root) {
                let msg = format!("kode-memory: approve {}", id2);
                if let Err(e) = git_sync::commit_and_push(&h2.root, &msg) {
                    tracing::warn!("memory.git_sync commit_and_push failed: {}", e);
                }
            }
        });
    }

    Ok(ReviewResult {
        outcome: match outcome {
            ReviewOutcome::Approved => "approved",
            ReviewOutcome::Rejected => "rejected",
            ReviewOutcome::Blacklisted => "blacklisted",
        }
        .to_string(),
        author_energy: energy,
        remaining_pending: remaining,
    })
}

/// 给定 fact id,取完整 fact(供 supersedes 链溯源时展示老条目)。
pub async fn memory_read_fact(
    handle: State<Arc<MemoryHandle>>,
    id: String,
) -> Result<FactDto, String> {
    let h = handle.inner().clone();
    let store = h.store.lock().await;
    let f = store.read(&id).map_err(err_to_string)?;
    Ok(FactDto::from(f))
}

/// 用户从 GUI 直接录一条(走 propose 路径,与 agent 走同一队列)。
/// author 默认填 "user" — 用户手动输入的视为高置信度,但仍要审。
#[derive(Debug, Clone, Deserialize)]
pub struct ProposeArgs {
    #[serde(flatten)]
    pub details: kode_memory::ProposalDetails,
    pub author: Option<String>,
    pub scope: String,
    pub body: String,
    #[serde(default)]
    pub tags: Vec<String>,
    pub rationale: Option<String>,
    pub confidence: Option<f32>,
    /// 跳过 FTS 近似查重(完全相同仍会拦)。仅在确认 candidates 是不同规则时才传 true。
    #[serde(default)]
    pub force: bool,
    /// 让前端显式触发"替换"路径:旧 fact 的 id
    #[serde(default)]
    pub supersedes: Option<String>,
    /// fact 种类:gotcha / invariant / recipe / dead_end / preference(默认 gotcha)
    #[serde(default)]
    pub kind: Option<String>,
}

pub async fn memory_propose(
    handle: State<Arc<MemoryHandle>>,
    app: AppHandle,
    args: ProposeArgs,
) -> Result<String, String> {
    let h = handle.inner().clone();
    let scope = Scope::parse(&args.scope).map_err(err_to_string)?;
    let kind = args
        .kind
        .as_deref()
        .map(Kind::parse)
        .transpose()
        .map_err(err_to_string)?;
    let author = args.author.unwrap_or_else(|| "user".into());
    // 用户手录视同 agent 提议:扣能量(防止前端写脚本爆刷),duplicate 时不扣
    {
        let mut budget = h.budget.lock().await;
        budget
            .try_charge(&author, COST_PROPOSE)
            .map_err(|e| format!("budget: {:?}", e))?;
    }
    let result = {
        let mut store = h.store.lock().await;
        store
            .propose_with_details(
                &author,
                None,
                scope,
                &args.body,
                args.tags,
                args.supersedes,
                args.confidence,
                args.rationale,
                args.force,
                kind,
                None,
                args.details,
            )
    };
    let result = match result {
        Ok(outcome) => outcome,
        Err(error) => {
            let _ = h.budget.lock().await.add(&author, COST_PROPOSE);
            return Err(err_to_string(error));
        }
    };
    use kode_memory::store::ProposeResult;
    match result {
        ProposeResult::Accepted { id } => {
            let pending_count = {
                let store = h.store.lock().await;
                store.count_pending().map_err(err_to_string)?
            };
            let _ = app.emit("memory-pending", pending_count as u64);
            Ok(id)
        }
        ProposeResult::Duplicate(info) => {
            // 退还能量
            let _ = h.budget.lock().await.add(&author, COST_PROPOSE);
            if info.pending {
                // Exact same proposal is already queued, open that one.
                return Ok(info.existing_id);
            }
            // 序列化 candidates 让前端展示;前端拿到后可触发 force / supersedes 重试
            let payload = serde_json::json!({
                "kind": "duplicate",
                "existing_id": info.existing_id,
                "similarity": info.similarity,
                "snippet": info.snippet,
                "candidates": info.candidates,
            });
            Err(payload.to_string())
        }
        ProposeResult::BodyTooLong { len, max } => {
            let _ = h.budget.lock().await.add(&author, COST_PROPOSE);
            Err(format!("body too long: {} > {}", len, max))
        }
        // Secrets, relayed envelopes and one-off details are never stored.
        ProposeResult::Excluded { reason } => {
            let _ = h.budget.lock().await.add(&author, COST_PROPOSE);
            Err(format!("excluded: {reason}"))
        }
        // A draft filed by hand always asks for review.
        other => Err(format!("unexpected proposal outcome: {other:?}")),
    }
}

fn err_to_string(e: impl std::fmt::Display) -> String {
    e.to_string()
}

// ============== Phase 10.9-13 新命令 ==============

/// Phase 10.12+10.13:全功能搜索。前端 Browse 面板用。
#[derive(Debug, Clone, Deserialize)]
pub struct SearchArgs {
    pub query: String,
    #[serde(default)]
    pub scope: Option<String>,
    /// 字符串数组,会按 Kind::parse 解析,无法识别的项忽略
    #[serde(default)]
    pub kinds: Vec<String>,
    #[serde(default)]
    pub subsystem: Option<String>,
    #[serde(default)]
    pub include_deprecated: bool,
    #[serde(default = "default_top_k")]
    pub top_k: usize,
    #[serde(default)]
    pub current_path: Option<String>,
}

fn default_top_k() -> usize {
    20
}

fn browse_search_opts(args: &SearchArgs) -> SearchOpts<'_> {
    let kinds: Vec<Kind> = args
        .kinds
        .iter()
        .filter_map(|s| Kind::parse(s).ok())
        .collect();
    SearchOpts {
        query: &args.query,
        top_k: args.top_k.max(1),
        scope: args.scope.as_deref(),
        kinds,
        subsystem: args.subsystem.as_deref(),
        include_deprecated: args.include_deprecated,
        current_path: args.current_path.as_deref(),
        // The owner browser lists admitted notes; observations have their own view.
        include_staged: false,
        exclude_pa_mirrors: true,
    }
}

pub async fn memory_search(
    handle: State<Arc<MemoryHandle>>,
    args: SearchArgs,
) -> Result<Vec<SearchHitDto>, String> {
    let h = handle.inner().clone();
    let opts = browse_search_opts(&args);
    let store = h.store.lock().await;
    let hits = store.search_with_opts(&opts).map_err(err_to_string)?;
    Ok(hits
        .into_iter()
        .map(|h| search_hit_to_dto(&store, h))
        .collect())
}

/// Phase 10.10:读 fact + 反链。给详情页用。
pub async fn memory_read_with_backlinks(
    handle: State<Arc<MemoryHandle>>,
    id: String,
) -> Result<FactWithBacklinksDto, String> {
    let h = handle.inner().clone();
    let store = h.store.lock().await;
    let r = store.read_with_backlinks(&id).map_err(err_to_string)?;
    let mut dto = FactWithBacklinksDto::from(r);
    dto.health = store.fact_health(&id).map_err(err_to_string)?;
    Ok(dto)
}

/// Owner-only, exposed by desktop IPC and never by MCP.
pub async fn memory_verify_fact(
    handle: State<Arc<MemoryHandle>>,
    id: String,
) -> Result<(), String> {
    let mut store = handle.store.lock().await;
    store.verify_fact(&id).map(|_| ()).map_err(err_to_string)
}

/// 用户从 GUI 直接 deprecate 一条 fact。文件 + SQLite 同步标记。
pub async fn memory_deprecate(
    handle: State<Arc<MemoryHandle>>,
    id: String,
    reason: String,
) -> Result<(), String> {
    let h = handle.inner().clone();
    let mut store = h.store.lock().await;
    store.deprecate(&id, &reason).map_err(err_to_string)
}

/// 用户在 Browse 面板修改已 approve fact 的 scope(例如提升为 global 跨项目共享)。
pub async fn memory_update_scope(
    handle: State<Arc<MemoryHandle>>,
    id: String,
    scope: String,
) -> Result<(), String> {
    let new_scope = Scope::parse(&scope).map_err(err_to_string)?;
    let h = handle.inner().clone();
    let mut store = h.store.lock().await;
    store.update_scope(&id, new_scope).map_err(err_to_string)
}

pub async fn memory_update_relations(
    handle: State<Arc<MemoryHandle>>,
    id: String,
    related: Vec<String>,
    contradicts: Vec<String>,
) -> Result<(), String> {
    let h = handle.inner().clone();
    let mut store = h.store.lock().await;
    store
        .update_relations(&id, related, contradicts)
        .map_err(err_to_string)
}

/// Phase 10.13:用户在 Browse 点击了某条 hit = 反馈"这条有用",
/// 写 SQLite + metrics.jsonl(后台聚合 task 也读同一份)。
pub async fn memory_bump_recall(
    handle: State<Arc<MemoryHandle>>,
    id: String,
    query: Option<String>,
) -> Result<(), String> {
    let h = handle.inner().clone();
    let mut store = h.store.lock().await;
    store
        .bump_recall(&id, query.as_deref())
        .map_err(err_to_string)
}

/// Record that the user traversed an existing graph edge from the detail view.
pub async fn memory_record_relation_followed(
    handle: State<Arc<MemoryHandle>>,
    from_id: String,
    to_id: String,
) -> Result<(), String> {
    let h = handle.inner().clone();
    let store = h.store.lock().await;
    store
        .record_relation_followed(&from_id, &to_id)
        .map(|_| ())
        .map_err(err_to_string)
}

/// Browse 面板空 query 时的「最近 fact」列表。按 created 倒序,默认 20 条。
/// 等价于 CLI `kode-memory recent` 但走 SearchHitDto 复用前端类型。
pub async fn memory_list_recent(
    handle: State<Arc<MemoryHandle>>,
    scope: Option<String>,
    since_hours: Option<u64>,
    limit: Option<usize>,
) -> Result<Vec<SearchHitDto>, String> {
    let h = handle.inner().clone();
    let store = h.store.lock().await;
    // since_hours 默认 30 天 — 让池子小的用户也能看到东西
    let since = since_hours.unwrap_or(24 * 30);
    let hits = store
        .list_recent(scope.as_deref(), since)
        .map_err(err_to_string)?;
    let lim = limit.unwrap_or(20);
    Ok(hits
        .into_iter()
        .take(lim)
        .map(|h| search_hit_to_dto(&store, h))
        .collect())
}

/// Browse 面板「按项目过滤」下拉:列出所有非 deprecated fact 出现过的 distinct scope。
pub async fn memory_list_scopes(
    handle: State<Arc<MemoryHandle>>,
) -> Result<Vec<String>, String> {
    let h = handle.inner().clone();
    let store = h.store.lock().await;
    store.distinct_scopes().map_err(err_to_string)
}

/// 状态栏 hover 卡片用的小聚合。30s 缓存。
pub async fn memory_metrics_summary(
    handle: State<Arc<MemoryHandle>>,
) -> Result<MetricsSummaryDto, String> {
    let h = handle.inner().clone();

    // Cache hit?
    {
        let cache = h.metrics_cache.lock().await;
        if let Some((t, dto)) = cache.as_ref() {
            if t.elapsed() < Duration::from_secs(30) {
                return Ok(dto.clone());
            }
        }
    }

    let agg = {
        let store = h.store.lock().await;
        store.metrics().aggregate_7d().map_err(err_to_string)?
    };
    let energy_by_author: Vec<EnergyEntryDto> = {
        let mut budget = h.budget.lock().await;
        budget
            .iter_authors()
            .into_iter()
            .map(|(author, energy)| EnergyEntryDto {
                author,
                energy,
                max: BudgetStore::max_energy(),
            })
            .collect()
    };
    let mut by_author: Vec<AuthorAcceptDto> = agg
        .by_author_accept_rate
        .into_iter()
        .map(|(author, s)| AuthorAcceptDto {
            author,
            accepts: s.accepts,
            total_reviews: s.total_reviews,
            rate: s.rate,
        })
        .collect();
    by_author.sort_by(|a, b| a.author.cmp(&b.author));
    let total_reviews_7d: u64 = by_author.iter().map(|s| s.total_reviews).sum();
    let relation_suggested_7d = agg.by_kind.get("relation_suggested").copied().unwrap_or(0);
    let relation_accepted_7d = agg.by_kind.get("relation_accepted").copied().unwrap_or(0);
    let relation_followed_7d = agg.by_kind.get("relation_followed").copied().unwrap_or(0);
    let relation_usage_7d = (relation_accepted_7d > 0)
        .then_some(relation_followed_7d as f32 / relation_accepted_7d as f32);

    let dto = MetricsSummaryDto {
        today_proposes: agg.today_proposes,
        accept_rate_7d: agg.accept_rate,
        total_reviews_7d,
        relation_suggested_7d,
        relation_accepted_7d,
        relation_followed_7d,
        relation_usage_7d,
        by_author,
        energy_by_author,
    };

    {
        let mut cache = h.metrics_cache.lock().await;
        *cache = Some((Instant::now(), dto.clone()));
    }
    Ok(dto)
}

/// 后台监听 pending 目录,变化时 emit `memory-pending` 事件。
/// 这是事件驱动 sidebar/状态栏 badge 的廉价方案。
pub fn spawn_pending_watcher(handle: Arc<MemoryHandle>, app: AppHandle) {
    crate::runtime::spawn(async move {
        let mut last: Option<usize> = None;
        let watch = kode_bridge::pending_watch::PendingWatch::new(&handle.root);
        loop {
            if last.is_some() { watch.changed().await; }
            let count = {
                let store = handle.store.lock().await;
                match store.count_pending() {
                    Ok(n) => n,
                    Err(e) => {
                        tracing::warn!("memory.count_pending failed: {}", e);
                        drop(store);
                        watch.changed().await;
                        continue;
                    }
                }
            };
            if last != Some(count) {
                last = Some(count);
                let _ = app.emit("memory-pending", count as u64);
            }
        }
    });
}

/// **Phase 10.13** 后台聚合任务:每 1 小时把 metrics.jsonl 的 recall_clicked 事件
/// UPSERT 进 facts 表,推动「最近被点击的条目排名上升」。GUI 启动时也立刻跑一次,
/// 让重启后立刻有最新数据。
pub fn spawn_recall_aggregator(handle: Arc<MemoryHandle>) {
    crate::runtime::spawn(async move {
        // 启动 5s 后立刻跑一次 — 让重启用户看到最新排名
        tokio::time::sleep(tokio::time::Duration::from_secs(5)).await;
        loop {
            {
                let mut store = handle.store.lock().await;
                if let Err(e) = store.aggregate_recall_30d() {
                    tracing::warn!("memory.aggregate_recall_30d failed: {}", e);
                }
            }
            tokio::time::sleep(tokio::time::Duration::from_secs(3600)).await;
        }
    });
}

/// Git can block on network I/O. Keep it off the async runtime and leave
/// the interactive store available throughout fetch and push.
async fn run_memory_sync(
    root: PathBuf,
    manual: bool,
    remote: Option<String>,
) -> Result<git_sync::SyncReport, String> {
    crate::runtime::spawn_blocking(move || {
        git_sync::sync_background(
            &root,
            &git_sync::SyncOpts {
                do_pull: true,
                do_push: true,
                message: Some(if manual {
                    "kode-memory: manual sync".into()
                } else {
                    "kode-memory: periodic sync".into()
                }),
            },
            manual,
            remote.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

pub fn spawn_sync_task(handle: Arc<MemoryHandle>) {
    crate::runtime::spawn(async move {
        tokio::time::sleep(tokio::time::Duration::from_secs(2)).await;
        loop {
            if !git_sync::has_sync_config(&handle.root) || git_sync::is_enabled(&handle.root) {
                match run_memory_sync(handle.root.clone(), false, None).await {
                    Ok(report) => tracing::info!(?report, "memory.git_sync periodic"),
                    Err(e) => tracing::warn!(%e, "memory.git_sync periodic failed"),
                }
            }
            tokio::time::sleep(tokio::time::Duration::from_secs(300)).await;
        }
    });
}

// ============== git sync 配置命令 ==============

/// 获取当前 git sync 配置状态。
pub async fn memory_sync_config(
    handle: State<Arc<MemoryHandle>>,
) -> Result<serde_json::Value, String> {
    let h = handle.inner().clone();
    let cfg = git_sync::load_config(&h.root).map_err(|e| e.to_string())?;
    let initialized = git_sync::has_sync_config(&h.root);
    Ok(serde_json::json!({
        "configured": initialized,
        "initialized": initialized,
        "remote": cfg.remote,
        "auto_sync": cfg.auto_sync,
        "auto_push": cfg.auto_push,
        "sync_pending": cfg.sync_pending,
        "last_error": git_sync::last_error(&h.root),
        "branch": cfg.branch,
    }))
}

/// 设置 git sync 配置。传 remote 会调 init_repo 设置 remote。
#[derive(Debug, Clone, Deserialize)]
pub struct SyncConfigArgs {
    pub remote: Option<String>,
    pub auto_push: Option<bool>,
    pub auto_sync: Option<bool>,
    pub sync_pending: Option<bool>,
}

pub async fn memory_sync_config_set(
    handle: State<Arc<MemoryHandle>>,
    args: SyncConfigArgs,
) -> Result<(), String> {
    let root = handle.inner().root.clone();
    crate::runtime::spawn_blocking(move || {
        git_sync::configure(
            &root,
            args.remote.as_deref(),
            args.auto_push,
            args.auto_sync,
            args.sync_pending,
        )
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

/// 立即触发一次 git sync(pull → reconcile → push)。
#[derive(Debug, Clone, Deserialize)]
pub struct SyncNowArgs {
    pub remote: Option<String>,
}

pub async fn memory_sync_now(
    handle: State<Arc<MemoryHandle>>,
    args: SyncNowArgs,
) -> Result<serde_json::Value, String> {
    let report = run_memory_sync(handle.inner().root.clone(), true, args.remote).await?;
    Ok(serde_json::json!({
        "committed": report.committed,
        "pulled": report.pulled,
        "pushed": report.pushed,
        "reconciled": report.reconciled,
        "initialized": report.initialized,
        "skipped_reason": report.skipped_reason,
    }))
}

// ============== 兜底:即使 memory crate 打不开,GUI 也要能起 ==============
//
// 真实路径下 `MemoryHandle::open` 几乎不会失败(只在 ~ 不存在 + 当前目录不可写时崩),
// 但仍给一个 dummy `Result` 包装让 `lib.rs` setup 优雅降级。
pub fn try_open() -> Option<Arc<MemoryHandle>> {
    match MemoryHandle::open() {
        Ok(h) => Some(h),
        Err(e) => {
            tracing::warn!("memory subsystem disabled: {}", e);
            None
        }
    }
}

// ============== Phase 10.18:远端 memory 审核(通过 REST 调远端 server) ==============

/// GUI 是前端:远端 memory 审核一律经本机 bridge 的 node 代理,
/// 用本机 admin token,不持有远端 token、也不起 SSH 隧道。
async fn remote_memory_get(
    endpoint_id: &str,
    path: &str,
    query: &[(&str, &str)],
) -> Result<serde_json::Value, String> {
    crate::hosts_client::node_send(reqwest::Method::GET, endpoint_id, path, query, None)
        .await
        .map_err(|e| format!("memory request: {e}"))
}

pub async fn memory_list_pending_remote(endpoint_id: String) -> Result<Vec<PendingDto>, String> {
    let body = remote_memory_get(&endpoint_id, "/api/v1/memory/pending", &[]).await?;
    let arr = body.get("pending").and_then(|v| v.as_array())
        .ok_or_else(|| "missing 'pending' array".to_string())?;
    arr.iter().map(|item| serde_json::from_value(item.clone())
        .map_err(|e| format!("pending item decode: {e}"))).collect()
}

/// 远端审核。
fn remote_review_body(verdict: &VerdictDto) -> Result<serde_json::Value, serde_json::Error> {
    serde_json::to_value(serde_json::json!({ "verdict": verdict }))
}

pub async fn memory_review_remote(
    endpoint_id: String,
    id: String,
    verdict: VerdictDto,
) -> Result<ReviewResult, String> {
    let body = remote_review_body(&verdict).map_err(|e| e.to_string())?;
    let v = crate::hosts_client::node_send(
        reqwest::Method::POST,
        &endpoint_id,
        &format!("/api/v1/memory/pending/{id}/review"),
        &[],
        Some(body),
    )
    .await
    .map_err(|e| format!("memory review request: {e}"))?;
    Ok(ReviewResult {
        outcome: v.get("outcome").and_then(|x| x.as_str()).unwrap_or("unknown").to_string(),
        author_energy: v.get("author_energy").and_then(|x| x.as_f64()).unwrap_or(0.0) as f32,
        remaining_pending: 0,
    })
}

pub async fn memory_search_remote(
    endpoint_id: String,
    query: String,
    scope: Option<String>,
    top_k: Option<usize>,
) -> Result<Vec<serde_json::Value>, String> {
    let mut params: Vec<(&str, String)> = vec![("q", query)];
    if let Some(s) = scope { params.push(("scope", s)); }
    if let Some(k) = top_k { params.push(("top_k", k.to_string())); }
    let pairs: Vec<(&str, &str)> = params.iter().map(|(k, v)| (*k, v.as_str())).collect();
    let body = remote_memory_get(&endpoint_id, "/api/v1/memory/search", &pairs).await?;
    Ok(body.get("hits").and_then(|v| v.as_array()).cloned().unwrap_or_default())
}

/// 远端「最近 fact」列表(Browse 面板远端来源、空 query 默认视图)。
/// 走 bridge GET /api/v1/memory/recent;返回 hit 数组(形态与 search 一致)。
pub async fn memory_list_recent_remote(
    endpoint_id: String,
    scope: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<serde_json::Value>, String> {
    let mut params: Vec<(&str, String)> = Vec::new();
    if let Some(s) = scope { params.push(("scope", s)); }
    if let Some(l) = limit { params.push(("limit", l.to_string())); }
    let pairs: Vec<(&str, &str)> = params.iter().map(|(k, v)| (*k, v.as_str())).collect();
    let body = remote_memory_get(&endpoint_id, "/api/v1/memory/recent", &pairs).await?;
    Ok(body.get("hits").and_then(|v| v.as_array()).cloned().unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::{remote_review_body, VerdictDto};
    use serde_json::json;

    #[test]
    fn browse_search_excludes_pa_mirrors() {
        let args = serde_json::from_value(json!({ "query": "example" })).unwrap();
        assert!(super::browse_search_opts(&args).exclude_pa_mirrors);
    }

    #[test]
    fn remote_review_wraps_verdict_for_bridge_contract() {
        let approve = remote_review_body(&VerdictDto::Approve).expect("serialize approve");
        assert_eq!(approve, json!({ "verdict": { "kind": "approve" } }));

        let reject = remote_review_body(&VerdictDto::Reject {
            reason: "not useful".into(),
        })
        .expect("serialize reject");
        assert_eq!(
            reject,
            json!({
                "verdict": {
                    "kind": "reject",
                    "reason": "not useful"
                }
            })
        );
    }
}
