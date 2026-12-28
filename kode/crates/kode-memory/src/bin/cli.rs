//! kode-memory CLI:让用户/agent 不开 GUI 就能玩 memory 系统。
//!
//! 子命令:
//!   init                        初始化目录,可选 --with-baseline 灌种子
//!   propose --rule ... --why ...              提议一条 fact 进 pending
//!   pending [--limit N]         列待审
//!   review <id> --verdict X     审核
//!   search <query>              检索已审核 facts
//!   recent [--hours N]          看最近写入
//!   read <id>                   看一条完整 fact
//!   deprecate <id> --reason     标 deprecated
//!   budget [author]             看能量
//!   dashboard                   总览
//!   migrate-scopes [--dry-run]   预览/幂等合并历史子目录、worktree 分裂 Scope
//!   backfill-metadata [--dry-run] 预览/幂等回填 applies_to 与 subsystem
//!   heal-runtime [--dry-run]     预览/自愈 MCP 与 Hook 配置漂移
//!   auto-committed [--hours N]   静默审计流:近期自动入库的记忆(含 ULID 与 Revert 用 id)
//!   staged                       14 天观察池中的记忆
//!   revert <id> [--reason]       撤销一条自动入库的记忆,恢复被它替换的旧条
//!   experiences [--scope S]      按项目聚合的经验(recipe / gotcha / invariant 与证据)
//!   parity-check --index FILE    对照 backend 自己的 MEMORY.md,报告双写漂移
//!
//! 路径默认 ~/.kode-memory,可用 --root 或 env KODE_MEMORY_ROOT 覆盖。

use anyhow::{Context, Result};
use chrono::{DateTime, Local};
use clap::{Parser, Subcommand, ValueEnum};
use kode_memory::{
    budget::{
        approve_refund, BudgetError, BudgetStore, COST_PROPOSE, MAX_ENERGY, PENALTY_BLACKLIST,
        PENALTY_REJECT, PENALTY_REVERT, SUSPEND_SECS,
    },
    git_sync::{self, SyncOpts},
    parity,
    store::{ProposeResult, ReviewOutcome, Verdict},
    Kind, MemoryStore, Scope,
};
use std::path::PathBuf;

/// 嵌入到 binary 里的 baseline seeds(`init --with-baseline` 用)
const BASELINE_SEEDS: &str = include_str!("../../tests/baseline/seeds.jsonl");

#[derive(Parser)]
#[command(
    name = "kode-memory",
    version,
    about = "Shared memory pool for AI agents"
)]
struct Cli {
    /// memory 根目录(默认 ~/.kode-memory,或 env KODE_MEMORY_ROOT)
    #[arg(long, global = true)]
    root: Option<PathBuf>,

    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// 初始化 memory 目录;--with-baseline 灌入 50+ 种子 fact 用于体验
    Init {
        #[arg(long)]
        with_baseline: bool,
    },
    /// 提议一条新 fact(进 pending,等审核)
    Propose {
        /// 核心规则
        #[arg(long)]
        rule: String,
        /// 遵循规则的原因
        #[arg(long)]
        why: String,
        /// 可选操作步骤
        #[arg(long)]
        how: Option<String>,
        #[arg(long, default_value = "user")]
        author: String,
        #[arg(long, default_value = "shared")]
        scope: String,
        /// 逗号分隔
        #[arg(long, default_value = "")]
        tags: String,
        #[arg(long)]
        confidence: Option<f32>,
        #[arg(long)]
        supersedes: Option<String>,
        #[arg(long)]
        rationale: Option<String>,
        #[arg(long)]
        session: Option<String>,
        /// 跳过 FTS 近似查重(完全相同仍会拦)。仅在确认 candidates 是不同语义时使用
        #[arg(long, default_value_t = false)]
        force: bool,
        /// fact 种类:gotcha / invariant / recipe / dead_end / preference(默认 gotcha)
        #[arg(long)]
        kind: Option<String>,
    },
    /// 列待审提议
    Pending {
        #[arg(long, default_value_t = 20)]
        limit: usize,
        /// 输出 JSON 而非彩色文本(供脚本/Go server 解析)
        #[arg(long, default_value_t = false)]
        json: bool,
    },
    /// 审核一条 pending
    Review {
        id: String,
        #[arg(long)]
        verdict: VerdictArg,
        #[arg(long, default_value = "")]
        reason: String,
        #[arg(long)]
        edited_body: Option<String>,
        #[arg(long)]
        edited_scope: Option<String>,
        /// 逗号分隔
        #[arg(long)]
        edited_tags: Option<String>,
        #[arg(long)]
        edited_confidence: Option<f32>,
        /// 输出 JSON 而非彩色文本(供脚本/Go server 解析)
        #[arg(long, default_value_t = false)]
        json: bool,
    },
    /// 关键词搜索 facts
    Search {
        query: String,
        #[arg(long)]
        scope: Option<String>,
        #[arg(long, default_value_t = 5)]
        top_k: usize,
        /// 输出 JSON 而非彩色文本(供脚本/Go server 解析)
        #[arg(long, default_value_t = false)]
        json: bool,
    },
    /// 看一条完整 fact
    Read { id: String },
    /// Refresh Obsidian links in approved memory notes.
    RefreshObsidianLinks,
    /// 列最近 N 小时新增 facts
    Recent {
        #[arg(long, default_value_t = 24)]
        hours: u64,
        #[arg(long)]
        scope: Option<String>,
    },
    /// 标记 fact deprecated
    Deprecate {
        id: String,
        #[arg(long)]
        reason: String,
    },
    /// 查看能量预算
    Budget {
        /// 不指定时列出所有 author
        author: Option<String>,
    },
    /// 总览
    Dashboard,
    /// Git 同步已审核记忆。待审稿需显式开启。
    Sync {
        /// 初始化:git init + 写 .gitattributes/.gitignore + add remote + 写 sync.json
        #[arg(long)]
        init: bool,
        /// git remote url(init 时必填)
        #[arg(long)]
        remote: Option<String>,
        /// 分支名(默认 main)
        #[arg(long)]
        branch: Option<String>,
        /// 本次只 pull 不 push
        #[arg(long)]
        no_push: bool,
        /// 是否同步待审提议和审核理由到 Git 历史。默认 false。单独指定只保存设置。
        #[arg(long, value_name = "true|false")]
        sync_pending: Option<bool>,
        /// 启用 auto_sync
        #[arg(long, conflicts_with = "disable")]
        enable: bool,
        /// 禁用 auto_sync
        #[arg(long, conflicts_with = "enable")]
        disable: bool,
    },
    /// Codex command hook entrypoint. Intended to be called by ~/.codex/hooks.json.
    CodexHook,
    /// Remove retired PreToolUse hooks and deduplicate installed Kode hooks.
    /// With no paths, repair existing CodeBuddy/Claude/Tclaude/Codex/Tcodex configs.
    RepairHooks { paths: Vec<PathBuf> },
    /// CodeBuddy/Claude command hook bridge. Rewrites session_id → KODE_SESSION_ID
    /// and relays to KODE_HOOK_SOCK. Called by ~/.codebuddy|.claude/settings.json hooks.
    CodebuddyHook,
    /// Cursor Agent command hook. Called by ~/.cursor/hooks.json.
    CursorHook {
        /// sessionStart / afterAgentResponse / stop
        event: Option<String>,
    },
    /// Preview or apply an idempotent merge of historical split project scopes.
    /// Derives aliases from the private path registry; never hardcodes a checkout.
    MigrateScopes {
        /// Read-only preview of facts, aliases, conflicts and registry repairs.
        #[arg(long, default_value_t = false)]
        dry_run: bool,
        /// Also backfill applies_to/subsystem while migrating.
        #[arg(long, default_value_t = false)]
        with_metadata: bool,
        /// Machine-readable plan/report.
        #[arg(long, default_value_t = false)]
        json: bool,
        /// Explicit FROM=TO scope remap (repeatable), for operator-confirmed orphans.
        #[arg(long = "alias", value_name = "FROM=TO")]
        aliases: Vec<String>,
    },
    /// Read-only drift checklist (or safe in-place repair) of managed MCP/Hook config.
    HealRuntime {
        /// Restore the retained standalone registration for this backend.
        #[arg(long, conflicts_with = "dry_run")]
        rollback_shared: Option<String>,
        #[arg(long, default_value_t = false)]
        dry_run: bool,
        #[arg(long, default_value_t = false)]
        json: bool,
    },
    /// Preview or apply an idempotent backfill of applies_to / subsystem.
    BackfillMetadata {
        #[arg(long, default_value_t = false)]
        dry_run: bool,
        #[arg(long, default_value_t = false)]
        json: bool,
    },
    /// List memory that entered facts/ without a review click (default: last 7 days)
    AutoCommitted {
        #[arg(long, default_value_t = 168)]
        hours: u64,
        #[arg(long)]
        scope: Option<String>,
        #[arg(long, default_value_t = false)]
        json: bool,
    },
    /// List memory waiting in the observation pool
    Staged {
        #[arg(long, default_value_t = false)]
        json: bool,
    },
    /// Undo an automatic admission and restore what it replaced
    Revert {
        id: String,
        #[arg(long, default_value = "reverted by owner")]
        reason: String,
        #[arg(long, default_value_t = false)]
        json: bool,
    },
    /// Show the experience recorded for each project
    Experiences {
        #[arg(long)]
        scope: Option<String>,
        #[arg(long, default_value_t = false)]
        json: bool,
    },
    /// Compare the vault with a backend's own MEMORY.md index (dual-write drift)
    ParityCheck {
        #[arg(long)]
        index: PathBuf,
        #[arg(long)]
        scope: Option<String>,
        #[arg(long, default_value_t = false)]
        json: bool,
    },
}

#[derive(Clone, Copy, ValueEnum, PartialEq, Eq)]
enum VerdictArg {
    Approve,
    EditThenApprove,
    Reject,
    Blacklist,
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    let root = resolve_root(cli.root)?;

    match cli.cmd {
        Cmd::Init { with_baseline } => cmd_init(&root, with_baseline),
        Cmd::Propose {
            rule,
            why,
            how,
            author,
            scope,
            tags,
            confidence,
            supersedes,
            rationale,
            session,
            force,
            kind,
        } => {
            anyhow::ensure!(!rule.trim().is_empty() && !why.trim().is_empty(),
                "Pass non-empty --rule and --why, with optional --how.");
            kode_memory::mcp_server::validate_structured_memory_fields(&rule, &why, how.as_deref())?;
            let body = kode_memory::mcp_server::format_structured_memory_body(&rule, &why, how.as_deref());
            cmd_propose(
                &root,
                &author,
                session.as_deref(),
                &scope,
                &body,
                &tags,
                supersedes,
                confidence,
                rationale,
                force,
                kind.as_deref(),
            )
        }
        Cmd::Pending { limit, json } => cmd_pending(&root, limit, json),
        Cmd::Review {
            id,
            verdict,
            reason,
            edited_body,
            edited_scope,
            edited_tags,
            edited_confidence,
            json,
        } => cmd_review(
            &root,
            &id,
            verdict,
            &reason,
            edited_body,
            edited_scope,
            edited_tags,
            edited_confidence,
            json,
        ),
        Cmd::Search {
            query,
            scope,
            top_k,
            json,
        } => cmd_search(&root, &query, scope.as_deref(), top_k, json),
        Cmd::Read { id } => cmd_read(&root, &id),
        Cmd::RefreshObsidianLinks => {
            let store = MemoryStore::open(&root)?;
            println!("Refreshed {} notes", store.refresh_obsidian_links()?);
            Ok(())
        }
        Cmd::Recent { hours, scope } => cmd_recent(&root, hours, scope.as_deref()),
        Cmd::Deprecate { id, reason } => cmd_deprecate(&root, &id, &reason),
        Cmd::Budget { author } => cmd_budget(&root, author.as_deref()),
        Cmd::Dashboard => cmd_dashboard(&root),
        Cmd::Sync {
            init,
            remote,
            branch,
            no_push,
            enable,
            disable,
            sync_pending,
        } => cmd_sync(&root, init, remote, branch, no_push, enable, disable, sync_pending),
        Cmd::CodexHook => kode_memory::codex_hook::run(),
        Cmd::RepairHooks { paths } => {
            let paths = if paths.is_empty() {
                kode_memory::hook_setup::target_settings()
                    .into_iter()
                    .chain(kode_memory::hook_setup::codex_hook_targets())
                    .map(|(_, path)| path)
                    .collect()
            } else {
                paths
            };
            for path in paths {
                if path.exists() {
                    kode_memory::hook_setup::repair_existing_hooks(&path)
                        .map_err(anyhow::Error::msg)?;
                    println!("Repaired {}", path.display());
                }
            }
            Ok(())
        }
        Cmd::CodebuddyHook => kode_memory::codebuddy_hook::run(),
        Cmd::CursorHook { event } => kode_memory::cursor_hook::run(event.as_deref()),
        Cmd::MigrateScopes {
            dry_run,
            with_metadata,
            json,
            aliases,
        } => {
            let mut explicit = Vec::new();
            for alias in &aliases {
                let (from, to) = alias.split_once('=').context("--alias expects FROM=TO")?;
                explicit.push((from.trim().to_owned(), to.trim().to_owned()));
            }
            let report =
                kode_memory::store::migrate_scopes(&root, dry_run, with_metadata, &explicit)?;
            print_migration_report(&report, json)
        }
        Cmd::HealRuntime { dry_run, json, rollback_shared } => {
            if let Some(backend) = rollback_shared {
                let dir = kode_memory::runtime_context::runtime_dir().context("Missing runtime directory")?;
                kode_memory::runtime_context::rollback(&dir, &backend)?;
                return Ok(());
            }
            cmd_heal_runtime(dry_run, json)
        },
        Cmd::BackfillMetadata { dry_run, json } => {
            let report = kode_memory::store::backfill_metadata(&root, dry_run)?;
            print_migration_report(&report, json)
        }
        Cmd::AutoCommitted { hours, scope, json } => {
            cmd_auto_committed(&root, hours, scope.as_deref(), json)
        }
        Cmd::Staged { json } => cmd_staged(&root, json),
        Cmd::Revert { id, reason, json } => cmd_revert(&root, &id, &reason, json),
        Cmd::Experiences { scope, json } => cmd_experiences(&root, scope.as_deref(), json),
        Cmd::ParityCheck { index, scope, json } => {
            cmd_parity(&root, &index, scope.as_deref(), json)
        }
    }
}

/// Open without locking or reconciling. A vault that has no index yet, such as
/// one copied from another machine, is indexed once.
fn read_only_store(root: &std::path::Path) -> Result<MemoryStore> {
    MemoryStore::open_index_only(root).or_else(|_| MemoryStore::open(root))
}

/// The silent audit trail of automatic admission. It never opens the review
/// queue: a note that needed the owner is in `pending`, not here. The read-only
/// commands below never lock, reconcile or migrate the vault.
fn cmd_auto_committed(
    root: &std::path::Path,
    hours: u64,
    scope: Option<&str>,
    json: bool,
) -> Result<()> {
    let store = read_only_store(root)?;
    let records = store.auto_committed_since(scope, hours)?;
    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "hours": hours, "scope": scope, "count": records.len(),
                "items": records.iter().map(|r| serde_json::json!({
                    "id": r.id, "revert_id": r.id, "title": r.title, "kind": r.kind, "scope": r.scope,
                    "trigger_source": r.trigger_source, "committed_at": r.committed_at,
                    "snippet": r.snippet, "supersedes": r.supersedes, "reverted": r.reverted,
                })).collect::<Vec<_>>(),
            }))?
        );
        return Ok(());
    }
    if records.is_empty() {
        println!("{}(最近 {}h 没有自动入库){}", c_dim(), hours, c_reset());
        return Ok(());
    }
    println!(
        "{}最近 {}h 自动入库 {} 条{}",
        c_bold(),
        hours,
        records.len(),
        c_reset()
    );
    for r in &records {
        println!(
            "  {} {} [{}] {}{}{}",
            c_dim_text(&local_time(&r.committed_at)),
            r.id,
            r.kind,
            first_line_clip(&r.snippet, 100),
            if r.reverted { " (已撤销)" } else { "" },
            c_dim()
        );
    }
    println!(
        "{}  撤销:kode-memory revert <id> --reason <原因>{}",
        c_dim(),
        c_reset()
    );
    Ok(())
}

fn cmd_staged(root: &std::path::Path, json: bool) -> Result<()> {
    let store = read_only_store(root)?;
    let records = store.list_staged()?;
    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(
                &serde_json::json!({ "count": records.len(), "items": records })
            )?
        );
        return Ok(());
    }
    if records.is_empty() {
        println!("{}(观察池为空){}", c_dim(), c_reset());
        return Ok(());
    }
    println!("{}观察池 {} 条{}", c_bold(), records.len(), c_reset());
    for r in &records {
        println!(
            "  {} {} [{}] 剩余 {} 天 · {} 个会话 · {}",
            c_dim_text(&local_time(&r.staged_at)),
            r.hit.id,
            r.hit.kind,
            r.days_left,
            r.observations,
            first_line_clip(&r.hit.snippet, 100)
        );
    }
    Ok(())
}

fn cmd_revert(root: &std::path::Path, id: &str, reason: &str, json: bool) -> Result<()> {
    let mut store = MemoryStore::open(root)?;
    let author = store.read(id)?.meta.author;
    let report = store.revert(id, reason)?;
    if report.automatic {
        let mut budget = BudgetStore::open(root)?;
        let _ = budget.penalize(&author, PENALTY_REVERT);
        let _ = budget.suspend(&author, now_unix() + SUSPEND_SECS);
    }
    if git_sync::is_enabled(root) {
        if let Err(e) = git_sync::commit_and_push(root, &format!("kode-memory: revert {id}")) {
            eprintln!("{}  ⚠ git sync failed: {}{}", c_yellow(), e, c_reset());
        }
    }
    if json {
        println!(
            "{}",
            serde_json::to_string(&serde_json::json!({
                "id": report.id, "restored": report.restored, "automatic": report.automatic,
            }))?
        );
    } else {
        println!("{}✓ reverted{} {}", c_green(), c_reset(), report.id);
        for restored in &report.restored {
            println!("  恢复了被它替换的旧条:{restored}");
        }
    }
    Ok(())
}

fn cmd_experiences(root: &std::path::Path, scope: Option<&str>, json: bool) -> Result<()> {
    let store = read_only_store(root)?;
    let projects = store.experiences(scope)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&projects)?);
        return Ok(());
    }
    if projects.is_empty() {
        println!("{}(没有项目级经验){}", c_dim(), c_reset());
        return Ok(());
    }
    for project in &projects {
        let counts: Vec<String> = project
            .counts
            .iter()
            .map(|(kind, n)| format!("{kind} {n}"))
            .collect();
        println!(
            "{}{} ({}){}",
            c_bold(),
            project.slug,
            counts.join(", "),
            c_reset()
        );
        for item in project.items.iter().take(10) {
            println!(
                "  [{}] {} {}",
                item.kind,
                item.id,
                first_line_clip(&item.snippet, 100)
            );
        }
        if project.items.len() > 10 {
            println!(
                "{}  ... 还有 {} 条{}",
                c_dim(),
                project.items.len() - 10,
                c_reset()
            );
        }
    }
    Ok(())
}

fn cmd_parity(
    root: &std::path::Path,
    index: &PathBuf,
    scope: Option<&str>,
    json: bool,
) -> Result<()> {
    let entries = parity::parse_memory_index(&std::fs::read_to_string(index)?);
    let store = read_only_store(root)?;
    let scopes: Vec<String> = scope.map(|s| vec![s.to_owned()]).unwrap_or_default();
    let report = store.parity(&entries, &scopes)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&report)?);
    } else {
        println!("{}", parity::render(&report));
    }
    Ok(())
}

fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn cmd_heal_runtime(dry_run: bool, json: bool) -> Result<()> {
    use kode_memory::hook_setup::{heal_hook_commands, runtime_config_report, RuntimeHealItem};
    let report: Vec<RuntimeHealItem> = if dry_run {
        runtime_config_report()
    } else {
        let mut items = heal_hook_commands();
        kode_memory::hook_setup::heal_memory_configs().map_err(anyhow::Error::msg)?;
        items.extend(runtime_config_report());
        items
    };
    if json {
        println!("{}", serde_json::to_string_pretty(&report)?);
    } else {
        println!(
            "{}运行态配置自愈检查:{} 项待修复 ({})",
            if dry_run { "dry-run " } else { "" },
            report.len(),
            if dry_run { "只读预览" } else { "已尝试安全修复,余项由宿主启动流程处理" }
        );
        for item in &report {
            println!("  [{}] {} :: {} -> {}", item.backend, item.path, item.issue, item.action);
        }
    }
    Ok(())
}

fn print_migration_report(
    report: &kode_memory::store::MigrationReport,
    json: bool,
) -> Result<()> {
    if json {
        println!("{}", serde_json::to_string_pretty(report)?);
        return Ok(());
    }
    let mode = if report.dry_run { "dry-run 预览" } else { "已应用" };
    println!("{}: facts 迁移 {} / 待审迁移 {} / 重复退役 {} / 注册表清理 {} / 元数据回填 {}",
        mode, report.facts_moved, report.pending_moved, report.facts_deprecated,
        report.registry_removals.len(), report.metadata.len());
    for alias in &report.aliases {
        println!("  scope {} -> {} ({} facts, {})", alias.from_scope, alias.to_scope, alias.facts, alias.reason);
    }
    for conflict in &report.conflicts {
        println!("  conflict {}", conflict);
    }
    for scope in &report.ambiguous_scopes {
        println!("  needs --alias {scope}=<target-scope> (cannot prove repository)");
    }
    for removal in &report.registry_removals {
        println!("  registry {}", removal);
    }
    for item in report.metadata.iter().take(20) {
        println!("  metadata {} applies_to={:?} subsystem={:?}", item.id, item.applies_to, item.subsystem);
    }
    if report.metadata.len() > 20 {
        println!("  ... {} more metadata entries", report.metadata.len() - 20);
    }
    Ok(())
}

fn resolve_root(arg: Option<PathBuf>) -> Result<PathBuf> {
    if let Some(p) = arg {
        return Ok(p);
    }
    if let Ok(v) = std::env::var("KODE_MEMORY_ROOT") {
        return Ok(PathBuf::from(v));
    }
    Ok(dirs::home_dir()
        .context("no home dir")?
        .join(".kode-memory"))
}

/// budget.json 当前在 `<root>/.kode/budget.json`(2026-06+)。
/// 兼容老布局 `<root>/budget.json`:`BudgetStore::open` 已经在迁移,
/// 但用户没跑过 open 时直接读 dashboard,这里回退一下。
fn budget_json_path(root: &std::path::Path) -> std::path::PathBuf {
    let new_path = root.join(".kode").join("budget.json");
    if new_path.exists() {
        return new_path;
    }
    let old_path = root.join("budget.json");
    if old_path.exists() {
        return old_path;
    }
    new_path
}

// ─── 子命令实现 ───────────────────────────────────────────────────────

fn cmd_init(root: &std::path::Path, with_baseline: bool) -> Result<()> {
    let existed = root.exists();
    let mut store = MemoryStore::open(root)?;
    let _ = BudgetStore::open(root)?;

    if existed {
        println!("{}存量目录:{}", c_dim(), root.display());
        println!(
            "{}已有 facts:{} | pending:{}{}",
            c_dim(),
            store.count()?,
            store.count_pending()?,
            c_reset()
        );
    } else {
        println!("{}✓ 初始化:{}{}", c_green(), root.display(), c_reset());
    }

    if with_baseline {
        let mut added = 0;
        for line in BASELINE_SEEDS.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with("//") {
                continue;
            }
            #[derive(serde::Deserialize)]
            struct Seed {
                #[allow(dead_code)]
                id: String,
                scope: String,
                body: String,
                #[serde(default)]
                tags: Vec<String>,
            }
            let s: Seed = serde_json::from_str(line)?;
            // baseline 灌入跳过 dedup —— seeds 之间互相相似是正常的,我们要全部
            let scope = Scope::parse(&s.scope)?;
            store.write_for_test("baseline", None, scope, &s.body, s.tags, None)?;
            added += 1;
        }
        println!("{}✓ baseline seeds:added={}{}", c_green(), added, c_reset());
    }

    println!();
    println!("下一步:");
    println!(
        "  {} kode-memory dashboard{}     # 看总览",
        c_cyan(),
        c_reset()
    );
    println!(
        "  {} kode-memory search 'PTY'{}  # 搜一搜",
        c_cyan(),
        c_reset()
    );
    println!(
        "  {} kode-memory propose --rule 'xxx' --why 'yyy'{} # 提议(进 pending)",
        c_cyan(),
        c_reset()
    );
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn cmd_propose(
    root: &std::path::Path,
    author: &str,
    session: Option<&str>,
    scope_str: &str,
    body: &str,
    tags_csv: &str,
    supersedes: Option<String>,
    confidence: Option<f32>,
    rationale: Option<String>,
    force: bool,
    kind_str: Option<&str>,
) -> Result<()> {
    let mut store = MemoryStore::open(root)?;
    let mut budget = BudgetStore::open(root)?;
    let scope = Scope::parse(scope_str)?;
    let kind = kind_str.map(Kind::parse).transpose()?;
    let tags: Vec<String> = tags_csv
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    // 扣能量
    let remaining = match budget.try_charge(author, COST_PROPOSE) {
        Ok(r) => r,
        Err(BudgetError::OutOfEnergy {
            current,
            needed,
            next_refill_at,
        }) => {
            eprintln!(
                "{}✗ 能量不足{}:当前 {:.2},需要 {:.2}。下次回血到 1 点 ≈ unix {}",
                c_red(),
                c_reset(),
                current,
                needed,
                next_refill_at
            );
            std::process::exit(2);
        }
        Err(e) => return Err(anyhow::anyhow!("{}", e)),
    };

    let r = match store.propose(
        author, session, scope, body, tags, supersedes, confidence, rationale, force, kind, None,
    ) {
        Ok(outcome) => outcome,
        Err(error) => {
            budget.add(author, COST_PROPOSE)?;
            return Err(error);
        }
    };
    match r {
        ProposeResult::Accepted { id } => {
            println!(
                "{}✓ pending{} id={} energy={:.2}/{}",
                c_green(),
                c_reset(),
                id,
                remaining,
                MAX_ENERGY
            );
            println!("  审核:kode-memory review {} --verdict approve", id);
        }
        ProposeResult::Duplicate(info) => {
            // 退还
            let _ = budget.add(author, COST_PROPOSE);
            println!(
                "{}⚠ duplicate{}:相似度 {:.2},已有 id={}",
                c_yellow(),
                c_reset(),
                info.similarity,
                info.existing_id
            );
            if info.pending {
                println!("  已在待审队列，未重复扣费");
                return Ok(());
            }
            println!("  老 fact 摘要:{}", info.snippet);
            if info.candidates.len() > 1 {
                println!("  其他相似候选:");
                for c in info.candidates.iter().skip(1) {
                    println!("    [{:.2}] {} {}", c.similarity, c.id, c.snippet);
                }
            }
            println!("  ⇒ 是同一规则换种说法 → 跳过");
            println!("  ⇒ 老 fact 该被替换 → --supersedes {}", info.existing_id);
            println!("  ⇒ 候选都是不同规则只是词汇撞车 → --force");
        }
        ProposeResult::BodyTooLong { len, max } => {
            let _ = budget.add(author, COST_PROPOSE);
            println!(
                "{}✗ body 超长{}:{} 字符,最大 {}。请拆成多条小 fact",
                c_red(),
                c_reset(),
                len,
                max
            );
        }
        // Nothing below this line stores a draft, so the provisional charge goes back.
        ProposeResult::Excluded { reason } => {
            let _ = budget.add(author, COST_PROPOSE);
            println!(
                "{}✗ 已排除（{}）{}:内容不会写入记忆。凭据、转述的系统消息、一次性细节和变更摘要不属于长期记忆。",
                c_red(),
                reason,
                c_reset()
            );
        }
        ProposeResult::Merged { id } => {
            let _ = budget.add(author, COST_PROPOSE);
            println!("{}ℹ 规则已存在{}:证据已并入 {}", c_dim(), c_reset(), id);
        }
        // The manual entry always asks for a review.
        ProposeResult::AutoCommitted { .. }
        | ProposeResult::Staged { .. }
        | ProposeResult::Promoted { .. } => unreachable!("manual proposals request review"),
    }
    Ok(())
}

fn cmd_pending(root: &std::path::Path, limit: usize, json: bool) -> Result<()> {
    let store = MemoryStore::open(root)?;
    let pending = store.list_pending()?;

    if json {
        let mut budget = BudgetStore::open(root).ok();
        let mut dtos: Vec<PendingDto> = Vec::new();
        for p in pending.iter().take(limit) {
            let author_energy = budget
                .as_mut()
                .map(|b| b.current_energy(&p.meta.author))
                .unwrap_or(0.0);
            dtos.push(PendingDto {
                id: p.meta.id.clone(),
                author: p.meta.author.clone(),
                session: p.meta.session.clone(),
                scope: p.meta.scope.clone(),
                created: p.meta.created.clone(),
                confidence: p.meta.confidence,
                tags: p.meta.tags.clone(),
                kind: p.meta.kind.as_str().to_string(),
                subsystem: p.meta.subsystem.clone(),
                supersedes: p.meta.supersedes.clone(),
                body: p.body.clone(),
                rationale: p.rationale.clone(),
                author_energy,
            });
        }
        let wrapper = PendingJson { pending: dtos };
        println!("{}", serde_json::to_string(&wrapper)?);
        return Ok(());
    }

    if pending.is_empty() {
        println!("{}(无待审){}", c_dim(), c_reset());
        return Ok(());
    }
    println!("{}{} 条待审{}", c_bold(), pending.len(), c_reset());
    for (i, p) in pending.iter().take(limit).enumerate() {
        println!();
        println!(
            "{}#{}{} {} {} [{}] tags={:?}",
            c_cyan(),
            i + 1,
            c_reset(),
            p.meta.id,
            c_dim_text(&local_time(&p.meta.created)),
            p.meta.author,
            p.meta.tags
        );
        println!(
            "  scope: {}  confidence: {:.2}",
            p.meta.scope, p.meta.confidence
        );
        println!("  body : {}", first_line_clip(&p.body, 200));
        if let Some(r) = &p.rationale {
            println!(
                "  why  : {}{}{}",
                c_dim(),
                first_line_clip(r, 200),
                c_reset()
            );
        }
    }
    if pending.len() > limit {
        println!(
            "{}... 还有 {} 条未显示(用 --limit 调){}",
            c_dim(),
            pending.len() - limit,
            c_reset()
        );
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn cmd_review(
    root: &std::path::Path,
    id: &str,
    verdict: VerdictArg,
    reason: &str,
    edited_body: Option<String>,
    edited_scope: Option<String>,
    edited_tags: Option<String>,
    edited_confidence: Option<f32>,
    json: bool,
) -> Result<()> {
    let mut store = MemoryStore::open(root)?;
    let mut budget = BudgetStore::open(root)?;
    let pending = store.read_pending(id)?;
    let author = pending.meta.author.clone();
    let trigger_source = pending.meta.trigger_source.clone();

    let v = match verdict {
        VerdictArg::Approve => Verdict::Approve,
        VerdictArg::EditThenApprove => Verdict::EditThenApprove {
            body: edited_body,
            tags: edited_tags.map(|s| {
                s.split(',')
                    .map(|t| t.trim().to_string())
                    .filter(|t| !t.is_empty())
                    .collect()
            }),
            scope: edited_scope.map(|s| Scope::parse(&s)).transpose()?,
            confidence: edited_confidence,
            related: None,
            contradicts: None,
            title: None,
        },
        VerdictArg::Reject => Verdict::Reject {
            reason: if reason.is_empty() {
                "(no reason)".into()
            } else {
                reason.into()
            },
        },
        VerdictArg::Blacklist => Verdict::Blacklist {
            reason: if reason.is_empty() {
                "(no reason)".into()
            } else {
                reason.into()
            },
        },
    };
    let outcome = store.review(id, v)?;
    let outcome_str;
    match outcome {
        ReviewOutcome::Approved => {
            let _ = budget.add(&author, approve_refund(trigger_source.as_deref()));
            outcome_str = "approved";
            if !json {
                println!(
                    "{}✓ approved{} → facts/  energy({})={:.2}",
                    c_green(),
                    c_reset(),
                    author,
                    budget.current_energy(&author)
                );
            }
            // best-effort git sync(失败不致命)
            if git_sync::is_enabled(root) {
                let msg = format!("kode-memory: approve {}", id);
                match git_sync::commit_and_push(root, &msg) {
                    Ok(true) if !json => println!("{}  ✓ git committed locally{}", c_dim(), c_reset()),
                    Ok(true) => {} // json 模式不打印
                    Ok(false) => {}
                    Err(e) => eprintln!("{}  ⚠ git sync failed: {}{}", c_yellow(), e, c_reset()),
                }
            }
        }
        ReviewOutcome::Rejected => {
            let _ = budget.penalize(&author, PENALTY_REJECT);
            outcome_str = "rejected";
            if !json {
                println!(
                    "{}✗ rejected{} → archive/  energy({})={:.2}",
                    c_yellow(),
                    c_reset(),
                    author,
                    budget.current_energy(&author)
                );
            }
        }
        ReviewOutcome::Blacklisted => {
            let _ = budget.penalize(&author, PENALTY_BLACKLIST);
            outcome_str = "blacklisted";
            if !json {
                println!(
                    "{}🚫 blacklisted{} → archive/  energy({})={:.2}",
                    c_red(),
                    c_reset(),
                    author,
                    budget.current_energy(&author)
                );
            }
        }
    }

    if json {
        let dto = ReviewJson {
            outcome: outcome_str.to_string(),
            author_energy: budget.current_energy(&author),
            id: id.to_string(),
        };
        println!("{}", serde_json::to_string(&dto)?);
    }

    Ok(())
}

fn cmd_search(
    root: &std::path::Path,
    query: &str,
    scope: Option<&str>,
    top_k: usize,
    json: bool,
) -> Result<()> {
    let store = MemoryStore::open(root)?;
    let hits = store.search(query, scope, top_k, false)?;

    if json {
        let dtos: Vec<SearchHitDto> = hits
            .iter()
            .map(|h| SearchHitDto {
                id: h.id.clone(),
                author: h.author.clone(),
                scope: h.scope.clone(),
                kind: h.kind.clone(),
                subsystem: h.subsystem.clone(),
                created: h.created.clone(),
                confidence: h.confidence,
                tags: h.tags.clone(),
                title: h.title.clone(),
                snippet: h.snippet.clone(),
                score: h.score,
            })
            .collect();
        let wrapper = SearchJson { hits: dtos };
        println!("{}", serde_json::to_string(&wrapper)?);
        return Ok(());
    }

    if hits.is_empty() {
        println!("{}(无命中){}", c_dim(), c_reset());
        return Ok(());
    }
    println!("{}{} 条命中{}", c_bold(), hits.len(), c_reset());
    for (i, h) in hits.iter().enumerate() {
        println!();
        println!(
            "{}#{}{} {} {} score={:.3} [{}]",
            c_cyan(),
            i + 1,
            c_reset(),
            h.id,
            c_dim_text(&local_time(&h.created)),
            h.score,
            h.author
        );
        println!(
            "  scope: {}  conf: {:.2}  tags: {:?}",
            h.scope, h.confidence, h.tags
        );
        println!("  {}", h.snippet);
    }
    Ok(())
}

fn cmd_read(root: &std::path::Path, id: &str) -> Result<()> {
    let store = MemoryStore::open(root)?;
    let f = store.read(id)?;
    println!("id        : {}", f.meta.id);
    println!("author    : {}", f.meta.author);
    println!("scope     : {}", f.meta.scope);
    println!("created   : {}", local_time(&f.meta.created));
    println!("confidence: {:.2}", f.meta.confidence);
    println!("tags      : {:?}", f.meta.tags);
    if let Some(s) = &f.meta.supersedes {
        println!("supersedes: {}", s);
    }
    if f.meta.deprecated {
        println!("{}deprecated: yes{}", c_yellow(), c_reset());
    }
    println!();
    println!("{}", f.body);
    Ok(())
}

fn cmd_recent(root: &std::path::Path, hours: u64, scope: Option<&str>) -> Result<()> {
    let store = MemoryStore::open(root)?;
    let hits = store.list_recent(scope, hours)?;
    if hits.is_empty() {
        println!("{}(最近 {}h 无新增){}", c_dim(), hours, c_reset());
        return Ok(());
    }
    println!(
        "{}最近 {}h 新增 {} 条{}",
        c_bold(),
        hours,
        hits.len(),
        c_reset()
    );
    for h in hits {
        println!(
            "  {} {} [{}] {}",
            c_dim_text(&local_time(&h.created)),
            h.id,
            h.author,
            first_line_clip(&h.snippet, 100)
        );
    }
    Ok(())
}

fn cmd_deprecate(root: &std::path::Path, id: &str, reason: &str) -> Result<()> {
    let mut store = MemoryStore::open(root)?;
    store.deprecate(id, reason)?;
    println!("{}✓ deprecated{} {}", c_green(), c_reset(), id);
    Ok(())
}

fn cmd_budget(root: &std::path::Path, author: Option<&str>) -> Result<()> {
    let mut budget = BudgetStore::open(root)?;
    if let Some(a) = author {
        let e = budget.current_energy(a);
        println!(
            "{}: {:.2} / {:.0}  ({})",
            a,
            e,
            MAX_ENERGY,
            energy_bar(e, MAX_ENERGY)
        );
    } else {
        // 列所有(读 .kode/budget.json,兼容老 budget.json)
        let path = budget_json_path(root);
        if !path.exists() {
            println!("{}(无 author 记录){}", c_dim(), c_reset());
            return Ok(());
        }
        let text = std::fs::read_to_string(&path)?;
        let v: serde_json::Value = serde_json::from_str(&text)?;
        let authors = v.get("authors").and_then(|v| v.as_object());
        if let Some(authors) = authors {
            if authors.is_empty() {
                println!("{}(无 author 记录){}", c_dim(), c_reset());
                return Ok(());
            }
            println!("{}{:<20} energy{}", c_bold(), "author", c_reset());
            let mut names: Vec<&str> = authors.keys().map(|s| s.as_str()).collect();
            names.sort();
            for name in names {
                let e = budget.current_energy(name);
                println!(
                    "  {:<20} {:.2}/{:.0}  {}",
                    name,
                    e,
                    MAX_ENERGY,
                    energy_bar(e, MAX_ENERGY)
                );
            }
        }
    }
    Ok(())
}

fn cmd_dashboard(root: &std::path::Path) -> Result<()> {
    let store = MemoryStore::open(root)?;
    let mut budget = BudgetStore::open(root)?;
    let n_facts = store.count()?;
    let n_pending = store.count_pending()?;
    let archive_path = root.join(".kode").join("archive").join("rejected");
    let n_rejected = if archive_path.exists() {
        std::fs::read_dir(&archive_path)?
            .filter_map(|e| e.ok())
            .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("md"))
            .count()
    } else {
        0
    };

    println!(
        "{}╭─ kode-memory dashboard ─────────────────────╮{}",
        c_bold(),
        c_reset()
    );
    println!("│  root       : {}", root.display());
    println!("│  facts      : {}", n_facts);
    println!("│  pending    : {}", n_pending);
    println!("│  rejected   : {}", n_rejected);
    println!("│");

    // top author by energy
    let path = budget_json_path(root);
    if path.exists() {
        let text = std::fs::read_to_string(&path)?;
        let v: serde_json::Value = serde_json::from_str(&text)?;
        if let Some(authors) = v.get("authors").and_then(|v| v.as_object()) {
            if !authors.is_empty() {
                println!("│  energy:");
                let mut names: Vec<&str> = authors.keys().map(|s| s.as_str()).collect();
                names.sort();
                for name in names {
                    let e = budget.current_energy(name);
                    println!(
                        "│    {:<16} {:.2}/{:.0}  {}",
                        name,
                        e,
                        MAX_ENERGY,
                        energy_bar(e, MAX_ENERGY)
                    );
                }
            }
        }
    }

    if n_pending > 0 {
        println!("│");
        println!(
            "│  {}⚠ {} 条待审{} → kode-memory pending",
            c_yellow(),
            n_pending,
            c_reset()
        );
    }

    // M5 metrics:7 天接受率 + by-author
    if let Ok(agg) = store.metrics().aggregate_7d() {
        println!("│");
        match agg.accept_rate {
            Some(r) => println!(
                "│  7d accept rate : {:.0}% (reviews={})",
                r * 100.0,
                agg.totals
            ),
            None => println!("│  7d accept rate : -- (无审核事件)"),
        }
        if !agg.by_author_accept_rate.is_empty() {
            let mut authors: Vec<&String> = agg.by_author_accept_rate.keys().collect();
            authors.sort();
            for a in authors {
                let s = &agg.by_author_accept_rate[a];
                let pct = match s.rate {
                    Some(r) => format!("{:.0}%", r * 100.0),
                    None => "--".to_string(),
                };
                println!("│    {:<16} {} ({}/{})", a, pct, s.accepts, s.total_reviews);
            }
        }
    }

    println!(
        "{}╰─────────────────────────────────────────────╯{}",
        c_bold(),
        c_reset()
    );
    Ok(())
}

fn cmd_sync(
    root: &std::path::Path,
    init: bool,
    remote: Option<String>,
    branch: Option<String>,
    no_push: bool,
    enable: bool,
    disable: bool,
    sync_pending: Option<bool>,
) -> Result<()> {
    if !init && (enable || disable || sync_pending.is_some()) {
        git_sync::configure(root, None, None, (enable || disable).then_some(enable), sync_pending)?;
        let cfg = git_sync::load_config(root)?;
        println!("auto_sync = {}, sync_pending = {}", cfg.auto_sync, cfg.sync_pending);
        return Ok(());
    }

    if init {
        let remote = remote.context("--init 需要 --remote <url>")?;
        let branch = branch.unwrap_or_else(|| "main".into());
        git_sync::init_repo(root, &remote, &branch)?;
        if sync_pending.is_some() || disable {
            git_sync::configure(root, None, None, Some(!disable), sync_pending)?;
        }
        println!(
            "{}✓ git repo initialized{}:{} branch={} remote={}",
            c_green(),
            c_reset(),
            root.join("vault").display(),
            branch,
            remote,
        );
        println!("  auto_sync = {}, auto_push = true, sync_pending = {}", !disable, sync_pending.unwrap_or(false));
        return Ok(());
    }

    // 默认:manual sync(忽略 auto_sync,首次会自动 init)
    let mut store = MemoryStore::open(root)?;
    let report = git_sync::sync_once(
        &mut store,
        root,
        &SyncOpts {
            do_pull: true,
            do_push: !no_push,
            message: None,
        },
        None,
    )?;

    if let Some(reason) = &report.skipped_reason {
        println!("{}(skipped: {}){}", c_dim(), reason, c_reset());
        return Ok(());
    }

    println!("{}sync report{}", c_bold(), c_reset());
    println!("  committed : {}", report.committed);
    println!(
        "  initialized : {}",
        if report.initialized {
            format!("{}yes{}", c_green(), c_reset())
        } else {
            "no".into()
        }
    );
    println!(
        "  pulled : {}",
        if report.pulled {
            format!(
                "{}yes{}+{} reconciled",
                c_green(),
                c_reset(),
                report.reconciled
            )
        } else {
            "no change".into()
        }
    );
    println!(
        "  pushed : {}",
        if report.pushed {
            format!("{}yes{}", c_green(), c_reset())
        } else {
            "no".into()
        }
    );
    Ok(())
}

// ─── JSON DTO ───────────────────────────────────────────────────────

#[derive(serde::Serialize)]
struct PendingJson {
    pending: Vec<PendingDto>,
}

#[derive(serde::Serialize)]
struct PendingDto {
    id: String,
    author: String,
    session: Option<String>,
    scope: String,
    created: String,
    confidence: f32,
    tags: Vec<String>,
    kind: String,
    subsystem: Option<String>,
    supersedes: Option<String>,
    body: String,
    rationale: Option<String>,
    author_energy: f32,
}

#[derive(serde::Serialize)]
struct SearchJson {
    hits: Vec<SearchHitDto>,
}

#[derive(serde::Serialize)]
struct SearchHitDto {
    id: String,
    author: String,
    scope: String,
    kind: String,
    subsystem: Option<String>,
    created: String,
    confidence: f32,
    tags: Vec<String>,
    title: Option<String>,
    snippet: String,
    score: f32,
}

#[derive(serde::Serialize)]
struct ReviewJson {
    outcome: String,
    author_energy: f32,
    id: String,
}

// ─── helpers ──────────────────────────────────────────────────────────

fn first_line_clip(s: &str, max: usize) -> String {
    let line = s.lines().next().unwrap_or("");
    if line.chars().count() > max {
        let mut idx = 0;
        let mut taken = 0;
        for (i, _) in line.char_indices() {
            if taken >= max {
                idx = i;
                break;
            }
            taken += 1;
        }
        format!("{}…", &line[..idx])
    } else {
        line.to_string()
    }
}

fn energy_bar(e: f32, max: f32) -> String {
    let segs = 10;
    let filled = ((e / max) * segs as f32).round().clamp(0.0, segs as f32) as usize;
    let empty = segs - filled;
    let color = if e >= 3.5 {
        c_green()
    } else if e >= 1.5 {
        c_yellow()
    } else {
        c_red()
    };
    format!(
        "{}{}{}{}{}",
        color,
        "█".repeat(filled),
        c_dim(),
        "░".repeat(empty),
        c_reset()
    )
}

fn local_time(s: &str) -> String {
    DateTime::parse_from_rfc3339(s)
        .map(|dt| {
            dt.with_timezone(&Local)
                .format("%Y-%m-%d %H:%M:%S %Z")
                .to_string()
        })
        .unwrap_or_else(|_| s.to_string())
}

fn c_reset() -> &'static str {
    if use_color() {
        "\x1b[0m"
    } else {
        ""
    }
}
fn c_bold() -> &'static str {
    if use_color() {
        "\x1b[1m"
    } else {
        ""
    }
}
fn c_dim() -> &'static str {
    if use_color() {
        "\x1b[2m"
    } else {
        ""
    }
}
fn c_red() -> &'static str {
    if use_color() {
        "\x1b[31m"
    } else {
        ""
    }
}
fn c_green() -> &'static str {
    if use_color() {
        "\x1b[32m"
    } else {
        ""
    }
}
fn c_yellow() -> &'static str {
    if use_color() {
        "\x1b[33m"
    } else {
        ""
    }
}
fn c_cyan() -> &'static str {
    if use_color() {
        "\x1b[36m"
    } else {
        ""
    }
}
fn c_dim_text(s: &str) -> String {
    format!("{}{}{}", c_dim(), s, c_reset())
}
fn use_color() -> bool {
    // 简单:tty 时上色,管道时不上色
    std::env::var("NO_COLOR").is_err() && atty()
}
fn atty() -> bool {
    // 标准库无 isatty,退化为 stdout fd 是否是 tty 用 unsafe libc
    // 没必要引依赖,粗暴判断:CI 或 NO_COLOR 时不上色
    std::env::var("CI").is_err() && std::env::var("TERM").map(|t| t != "dumb").unwrap_or(true)
}
