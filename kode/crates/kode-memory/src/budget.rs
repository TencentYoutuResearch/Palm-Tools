//! 能量预算账本:防 agent 提议泛滥让用户疲劳。
//!
//! 设计参考 `.specops/specs/memory-design.md` §3.2（2026-11 调优）:
//! - 上限 15 点（多 tab 共享同一 author 或高频开发期不易误触上限）
//! - propose 消耗 1 点（挂起期间占用配额，防单轮刷屏）
//! - approve / edit-then-approve 全额退还 1 点（高质量提议净消耗为 0，不再误伤好 agent）
//! - reject 额外 -0.5（总 -1.5）
//! - blacklist 额外 -2（总 -3）
//! - 能量不足 1 点时 propose 直接拒绝(out_of_energy)
//! - 6h 完整回血到上限（每 24 分钟恢复 1 点，避免被长时间卡死）
//!
//! 2026-12 分档扣费:待审草案(Tier 3)占 3 点,自动入库(Tier 1)占 1 点,
//! 观察池(Tier 2)占 0.5 点;自动入库被撤销时倒扣 4 点并暂停该作者 24 小时。
//! 所有 `auto_digest:<会话>` 共用一个能量桶,自动提炼的总速率因此有上限。
//!
//! 不变量(§8.6):事件驱动,每次变化立即落盘,**不要**批量异步。

use crate::store::{atomic_write, exclusive_lock};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const MAX_ENERGY: f32 = 15.0;
/// A draft someone filed by hand for the owner to review.
pub const COST_PROPOSE: f32 = 1.0;
/// Tier 3: a proposal routed to the review queue. It occupies the owner's
/// attention until it is reviewed, so it costs the most.
pub const COST_REVIEW: f32 = 3.0;
/// Tier 1: admitted at once from the user's own words, revertible.
pub const COST_AUTO_COMMIT: f32 = 1.0;
/// Tier 2: only observed; expires on its own when nothing confirms it.
pub const COST_STAGED: f32 = 0.5;
/// Undoing an automatic admission. Admission also pauses for `SUSPEND_SECS`.
pub const PENALTY_REVERT: f32 = 4.0;
pub const SUSPEND_SECS: u64 = 24 * 3600;
pub const REWARD_APPROVE: f32 = 1.0;

/// Every automatic digest shares one bucket. Separate per-conversation buckets
/// multiplied the limit by the number of conversations.
const DIGEST_BUCKET: &str = "auto_digest";

fn bucket(author: &str) -> String {
    if author.starts_with("auto_digest:") {
        DIGEST_BUCKET.to_owned()
    } else {
        author.to_owned()
    }
}

fn is_routed_author(author: &str) -> bool {
    author.starts_with("bot:") || author.starts_with("project:")
}

/// What an approval gives back: exactly what the draft cost to file.
pub fn approve_refund(trigger_source: Option<&str>) -> f32 {
    if trigger_source.is_some() {
        COST_REVIEW
    } else {
        COST_PROPOSE
    }
}
pub const PENALTY_REJECT: f32 = 0.5; // 额外,加上 propose 的 -1 共 -1.5
pub const PENALTY_BLACKLIST: f32 = 2.0; // 额外,加上 propose 的 -1 共 -3
/// 6h 完整回血一次(从 0 → MAX_ENERGY 需要 6 小时，即每 24 分钟恢复 1 点)
pub const REFILL_FULL_SECS: f32 = 6.0 * 3600.0;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthorBudget {
    pub author: String,
    /// 当前能量(实数,因为 +0.5 的 approve)
    pub energy: f32,
    /// 上次更新的 unix 秒。下次读时根据时间差补血
    pub last_update_ts: u64,
    /// 自动入库被撤销后,在此之前不再接受该作者的自动提案。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suspended_until: Option<u64>,
}

impl AuthorBudget {
    fn new(author: &str, now: u64) -> Self {
        Self {
            author: author.to_string(),
            energy: MAX_ENERGY,
            last_update_ts: now,
            suspended_until: None,
        }
    }

    /// 把存量能量按时间差补到上限(不超过 MAX_ENERGY)。
    fn refill_to_now(&mut self, now: u64) {
        if now <= self.last_update_ts {
            return;
        }
        let elapsed = (now - self.last_update_ts) as f32;
        let regen = (elapsed / REFILL_FULL_SECS) * MAX_ENERGY;
        self.energy = (self.energy + regen).min(MAX_ENERGY);
        self.last_update_ts = now;
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct BudgetFile {
    authors: HashMap<String, AuthorBudget>,
}

pub struct BudgetStore {
    path: PathBuf,
    file: BudgetFile,
}

impl BudgetStore {
    /// 打开能量账本。优先用 `<root>/.kode/budget.json`(2026-06+ 新布局),
    /// 兼容老 `<root>/budget.json`:如老文件存在且新位置无,则原子搬运。
    /// `MemoryStore::open` 会先把目录结构整出来,所以这里只读+写。
    pub fn open(root: impl AsRef<Path>) -> Result<Self> {
        let root = root.as_ref();
        let new_path = root.join(".kode").join("budget.json");
        let old_path = root.join("budget.json");

        std::fs::create_dir_all(root.join(".kode"))?;
        let _lock = exclusive_lock(&new_path.with_extension("lock"))?;
        // 兼容:若老布局有 budget.json 而新位置没,迁过去
        if old_path.exists() && !new_path.exists() {
            std::fs::rename(&old_path, &new_path).with_context(|| {
                format!(
                    "migrate budget {} -> {}",
                    old_path.display(),
                    new_path.display()
                )
            })?;
        }

        Ok(Self {
            file: Self::load(&new_path)?,
            path: new_path,
        })
    }

    // Reads see a complete snapshot thanks to atomic rename. Every mutation
    // takes a stable lock and re-reads the current ledger, even in long-lived
    // GUI, bridge and MCP processes. Never reset an unreadable ledger.
    fn load(path: &Path) -> Result<BudgetFile> {
        match std::fs::read(path) {
            Ok(data) => {
                serde_json::from_slice(&data).with_context(|| format!("parse {}", path.display()))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BudgetFile::default()),
            Err(e) => Err(e).with_context(|| format!("read {}", path.display())),
        }
    }

    fn begin_update(&mut self) -> Result<(std::fs::File, bool)> {
        let lock = exclusive_lock(&self.path.with_extension("lock"))?;
        self.file = Self::load(&self.path)?;
        let merged = Self::merge_digest_buckets(&mut self.file.authors);
        Ok((lock, merged))
    }

    /// Older ledgers kept one account per conversation. Combine what they
    /// spent into the shared bucket, preserving each account's refill date.
    fn merge_digest_buckets(authors: &mut HashMap<String, AuthorBudget>) -> bool {
        let aliases: Vec<String> = authors
            .keys()
            .filter(|author| author.starts_with("auto_digest:"))
            .cloned()
            .collect();
        if aliases.is_empty() {
            return false;
        }
        let now = now_secs();
        let mut suspended_until = None;
        let mut spent = 0.0;
        let mut latest = 0;
        for alias in aliases {
            let Some(mut old) = authors.remove(&alias) else {
                continue;
            };
            old.refill_to_now(now);
            suspended_until = suspended_until.max(old.suspended_until);
            spent += MAX_ENERGY - old.energy;
            latest = latest.max(old.last_update_ts);
        }
        let entry = authors
            .entry(DIGEST_BUCKET.to_owned())
            .or_insert_with(|| AuthorBudget::new(DIGEST_BUCKET, latest));
        entry.refill_to_now(now);
        entry.author = DIGEST_BUCKET.to_owned();
        entry.suspended_until = entry.suspended_until.max(suspended_until);
        entry.energy = (entry.energy - spent).max(0.0);
        entry.last_update_ts = latest.max(entry.last_update_ts);
        true
    }

    fn refresh(&mut self) {
        match Self::load(&self.path) {
            Ok(f) => self.file = f,
            Err(error) => tracing::warn!(%error, "using last known memory budget"),
        }
    }

    /// 拿一个 author 的当前能量(已应用回血)。
    pub fn current_energy(&mut self, author: &str) -> f32 {
        self.refresh();
        Self::merge_digest_buckets(&mut self.file.authors);
        let now = now_secs();
        let key = bucket(author);
        let entry = self
            .file
            .authors
            .entry(key.clone())
            .or_insert_with(|| AuthorBudget::new(&key, now));
        entry.refill_to_now(now);
        entry.energy
    }

    /// Inspect an account without creating a row for a new conversation.
    pub fn peek_energy(&self, author: &str) -> f32 {
        let current = Self::load(&self.path);
        let mut current = current.unwrap_or_else(|error| {
            tracing::warn!(%error, "using last known memory budget");
            self.file.clone()
        });
        Self::merge_digest_buckets(&mut current.authors);
        current
            .authors
            .get(&bucket(author))
            .map_or(MAX_ENERGY, |entry| {
                let mut entry = entry.clone();
                entry.refill_to_now(now_secs());
                entry.energy
            })
    }

    /// 尝试扣费。如果不够,返回 Err 含下次回血到 1 点的预计时间。
    pub fn try_charge(&mut self, author: &str, cost: f32) -> Result<f32, BudgetError> {
        let (_lock, _) = self.begin_update()?;
        let now = now_secs();
        let key = bucket(author);
        let entry = self
            .file
            .authors
            .entry(key.clone())
            .or_insert_with(|| AuthorBudget::new(&key, now));
        entry.refill_to_now(now);
        if entry.suspended_until.is_some_and(|until| until > now) {
            return Err(BudgetError::Suspended {
                until: entry.suspended_until.unwrap_or_default(),
            });
        }
        if entry.energy < cost {
            // 算还需多少秒能恢复到 cost
            let needed = cost - entry.energy;
            let secs_until = (needed / MAX_ENERGY * REFILL_FULL_SECS) as u64;
            return Err(BudgetError::OutOfEnergy {
                current: entry.energy,
                needed: cost,
                next_refill_at: now + secs_until,
            });
        }
        entry.energy -= cost;
        entry.last_update_ts = now;
        let remaining = entry.energy;
        self.persist()?;
        Ok(remaining)
    }

    /// 单纯加能量(approve 退还场景)。不会超过 MAX_ENERGY。
    pub fn add(&mut self, author: &str, delta: f32) -> Result<f32> {
        let (_lock, _) = self.begin_update()?;
        let now = now_secs();
        let key = bucket(author);
        let entry = self
            .file
            .authors
            .entry(key.clone())
            .or_insert_with(|| AuthorBudget::new(&key, now));
        entry.refill_to_now(now);
        entry.energy = (entry.energy + delta).min(MAX_ENERGY).max(0.0);
        entry.last_update_ts = now;
        let val = entry.energy;
        self.persist()?;
        Ok(val)
    }

    /// 单纯扣能量(reject/blacklist 额外惩罚场景)。可低于 0,但下次取时会用 0。
    pub fn penalize(&mut self, author: &str, delta: f32) -> Result<f32> {
        self.add(author, -delta)
    }

    /// Refuse automatic proposals from `author` until `until` (unix seconds).
    pub fn suspend(&mut self, author: &str, until: u64) -> Result<()> {
        let (_lock, _) = self.begin_update()?;
        let now = now_secs();
        let key = bucket(author);
        let entry = self
            .file
            .authors
            .entry(key.clone())
            .or_insert_with(|| AuthorBudget::new(&key, now));
        entry.suspended_until = Some(entry.suspended_until.unwrap_or_default().max(until));
        self.persist()
    }

    /// 列出所有 author 的当前能量(已应用回血)。给 GUI metrics summary 用,
    /// 不写盘 — 仅在内存里把每条 budget 算一次回血。
    /// 返回 (author, energy)。**顺序按 author 字典序**(便于 UI 稳定渲染)。
    pub fn iter_authors(&mut self) -> Vec<(String, f32)> {
        self.refresh();
        Self::merge_digest_buckets(&mut self.file.authors);
        let now = now_secs();
        // 先把所有 entry 补血到 now。这里直接 mut 借,避免 clone。
        for entry in self.file.authors.values_mut() {
            entry.refill_to_now(now);
        }
        let mut out: Vec<(String, f32)> = self
            .file
            .authors
            .iter()
            .map(|(k, v)| (k.clone(), v.energy))
            .collect();
        out.sort_by(|a, b| a.0.cmp(&b.0));
        out
    }

    /// Merge historical accounts by combining their unrefilled charges.
    /// Automatic digests always resolve to their shared bucket.
    pub fn route_authors(&mut self, route: impl Fn(&str) -> String) -> Result<()> {
        let (_lock, digest_merged) = self.begin_update()?;
        let aliases: Vec<_> = self
            .file
            .authors
            .keys()
            .filter_map(|author| {
                if matches!(author.as_str(), DIGEST_BUCKET | "shared") {
                    return None;
                }
                let owner = route(author);
                let orphan = !is_routed_author(author) && !is_routed_author(&owner);
                if orphan {
                    Some((author.clone(), "shared".to_owned(), true))
                } else if is_routed_author(&owner) && owner != *author {
                    Some((author.clone(), owner, false))
                } else {
                    None
                }
            })
            .collect();
        let changed = digest_merged
            || !aliases.is_empty()
            || self
                .file
                .authors
                .iter()
                .any(|(key, entry)| entry.author != *key);
        if !changed {
            return Ok(());
        }
        let previous = self.file.authors.clone();
        let now = now_secs();
        for (author, owner, orphan) in aliases {
            let Some(mut old) = self.file.authors.remove(&author) else {
                continue;
            };
            old.refill_to_now(now);
            let suspended = old.suspended_until.is_some_and(|until| until > now);
            if orphan && old.energy >= MAX_ENERGY && !suspended {
                continue;
            }
            let entry = self
                .file
                .authors
                .entry(owner.clone())
                .or_insert_with(|| AuthorBudget::new(&owner, now));
            entry.refill_to_now(now);
            entry.energy = (entry.energy - (MAX_ENERGY - old.energy)).max(0.0);
            entry.suspended_until = entry.suspended_until.max(old.suspended_until);
        }
        for (key, entry) in &mut self.file.authors {
            entry.author.clone_from(key);
        }
        if let Err(error) = self.persist() {
            self.file.authors = previous;
            return Err(error);
        }
        Ok(())
    }

    /// 上限,给 UI 渲染能量条用。
    pub fn max_energy() -> f32 {
        MAX_ENERGY
    }

    fn persist(&self) -> Result<()> {
        // tmp + rename 原子写
        let tmp = self.path.with_extension("json.tmp");
        let text = serde_json::to_string_pretty(&self.file)?;
        atomic_write(&tmp, &self.path, &text)
    }
}

#[derive(Debug, thiserror::Error)]
pub enum BudgetError {
    #[error("automatic admission suspended until unix {until}")]
    Suspended { until: u64 },
    #[error("out of energy: have {current:.2}, need {needed:.2}, refill at unix {next_refill_at}")]
    OutOfEnergy {
        current: f32,
        needed: f32,
        next_refill_at: u64,
    },
    #[error("budget io: {0}")]
    Io(#[from] anyhow::Error),
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn fresh_author_starts_full() {
        let tmp = TempDir::new().unwrap();
        let mut b = BudgetStore::open(tmp.path()).unwrap();
        assert_eq!(b.current_energy("codebuddy"), MAX_ENERGY);
    }

    #[test]
    fn try_charge_then_drain() {
        let tmp = TempDir::new().unwrap();
        let mut b = BudgetStore::open(tmp.path()).unwrap();
        let cap = MAX_ENERGY as usize;
        for _ in 0..cap {
            b.try_charge("a", COST_PROPOSE).unwrap();
        }
        // 打空后的下一次应该失败
        let err = b.try_charge("a", COST_PROPOSE).unwrap_err();
        match err {
            BudgetError::OutOfEnergy { current, .. } => assert!(current < COST_PROPOSE),
            other => panic!("unexpected: {:?}", other),
        }
    }

    #[test]
    fn approve_refunds_full_propose_cost() {
        let tmp = TempDir::new().unwrap();
        let mut b = BudgetStore::open(tmp.path()).unwrap();
        b.try_charge("a", COST_PROPOSE).unwrap();
        b.add("a", REWARD_APPROVE).unwrap();
        assert!((b.current_energy("a") - MAX_ENERGY).abs() < 1e-3);
    }

    #[test]
    fn reject_applies_extra_penalty() {
        let tmp = TempDir::new().unwrap();
        let mut b = BudgetStore::open(tmp.path()).unwrap();
        b.try_charge("a", COST_PROPOSE).unwrap();
        b.penalize("a", PENALTY_REJECT).unwrap();
        let expected = MAX_ENERGY - COST_PROPOSE - PENALTY_REJECT;
        assert!((b.current_energy("a") - expected).abs() < 1e-3);
    }

    #[test]
    fn blacklist_applies_heavy_penalty() {
        let tmp = TempDir::new().unwrap();
        let mut b = BudgetStore::open(tmp.path()).unwrap();
        b.try_charge("a", COST_PROPOSE).unwrap();
        b.penalize("a", PENALTY_BLACKLIST).unwrap();
        let expected = MAX_ENERGY - COST_PROPOSE - PENALTY_BLACKLIST;
        assert!((b.current_energy("a") - expected).abs() < 1e-3);
    }

    #[test]
    fn refill_over_time() {
        let tmp = TempDir::new().unwrap();
        let mut b = BudgetStore::open(tmp.path()).unwrap();
        // 把能量打到 0
        for _ in 0..(MAX_ENERGY as usize) {
            b.try_charge("a", COST_PROPOSE).unwrap();
        }
        // 手工把 last_update_ts 往回拨半个回血周期,应该回血一半
        let now = now_secs();
        let half_secs = (REFILL_FULL_SECS / 2.0) as u64;
        b.file.authors.get_mut("a").unwrap().last_update_ts = now - half_secs;
        b.persist().unwrap();
        let e = b.current_energy("a");
        assert!(
            (e - MAX_ENERGY / 2.0).abs() < 0.1,
            "expected ~{} after {}s, got {}",
            MAX_ENERGY / 2.0,
            half_secs,
            e
        );
    }

    #[test]
    fn concurrent_independent_handles_share_charges_and_refunds() {
        let tmp = TempDir::new().unwrap();
        let mut reviewer = BudgetStore::open(tmp.path()).unwrap();
        let writers: Vec<_> = (0..8)
            .map(|_| BudgetStore::open(tmp.path()).unwrap())
            .collect();
        std::thread::scope(|scope| {
            for (idx, mut writer) in writers.into_iter().enumerate() {
                scope.spawn(move || {
                    writer.try_charge("same", 1.0).unwrap();
                    writer.try_charge(&format!("author-{idx}"), 1.0).unwrap();
                });
            }
        });
        assert!((reviewer.peek_energy("same") - (MAX_ENERGY - 8.0)).abs() < 0.01);
        reviewer.add("same", 1.0).unwrap();
        let mut reader = BudgetStore::open(tmp.path()).unwrap();
        assert_eq!(reader.iter_authors().len(), 9);
        assert!((reader.current_energy("same") - (MAX_ENERGY - 7.0)).abs() < 0.01);
    }

    #[test]
    fn corrupt_ledger_is_never_silently_reset() {
        let tmp = TempDir::new().unwrap();
        let mut writer = BudgetStore::open(tmp.path()).unwrap();
        std::fs::write(&writer.path, "{").unwrap();
        assert!(writer.try_charge("same", 1.0).is_err());
        assert!(BudgetStore::open(tmp.path()).is_err());
        assert_eq!(std::fs::read_to_string(&writer.path).unwrap(), "{");
    }

    #[test]
    fn persist_across_open() {
        let tmp = TempDir::new().unwrap();
        {
            let mut b = BudgetStore::open(tmp.path()).unwrap();
            b.try_charge("alice", 2.0).unwrap();
        }
        let mut b2 = BudgetStore::open(tmp.path()).unwrap();
        // 重新打开,因时间差极短,energy 应仍约 MAX_ENERGY - 2.0
        let e = b2.current_energy("alice");
        let expected = MAX_ENERGY - 2.0;
        assert!(
            (e - expected).abs() < 0.01,
            "expected ~{} persisted, got {}",
            expected,
            e
        );
    }

    #[test]
    fn route_authors_persists_digest_migration_without_other_aliases() {
        let tmp = TempDir::new().unwrap();
        let mut budget = BudgetStore::open(tmp.path()).unwrap();
        let now = now_secs() + 60;
        let legacy = "auto_digest:bot:demo";
        let mut entry = AuthorBudget::new(legacy, now);
        entry.energy -= 3.0;
        entry.suspended_until = Some(now);
        budget.file.authors.insert(legacy.into(), entry);
        budget.persist().unwrap();

        budget.route_authors(str::to_owned).unwrap();

        let persisted = BudgetStore::load(&budget.path).unwrap().authors;
        assert_eq!(persisted.len(), 1);
        assert_eq!(persisted[DIGEST_BUCKET].author, DIGEST_BUCKET);
        assert_eq!(persisted[DIGEST_BUCKET].energy, MAX_ENERGY - 3.0);
        assert_eq!(persisted[DIGEST_BUCKET].suspended_until, Some(now));
    }

    #[test]
    fn digest_mutations_create_rows_with_canonical_inner_author() {
        let tmp = TempDir::new().unwrap();
        let alias = "auto_digest:bot:demo";
        for action in ["charge", "add", "penalize", "suspend"] {
            let mut budget = BudgetStore::open(tmp.path().join(action)).unwrap();
            match action {
                "charge" => {
                    budget.try_charge(alias, 1.0).unwrap();
                }
                "add" => {
                    budget.add(alias, 1.0).unwrap();
                }
                "penalize" => {
                    budget.penalize(alias, 1.0).unwrap();
                }
                _ => budget.suspend(alias, now_secs() + 60).unwrap(),
            }
            let persisted = BudgetStore::load(&budget.path).unwrap().authors;
            assert_eq!(persisted.len(), 1);
            assert_eq!(persisted[DIGEST_BUCKET].author, DIGEST_BUCKET);
        }
    }

    #[test]
    fn route_authors_removes_orphans_and_preserves_shared_debt_and_suspension() {
        let tmp = TempDir::new().unwrap();
        let mut budget = BudgetStore::open(tmp.path()).unwrap();
        budget.add("codebuddy", MAX_ENERGY).unwrap();
        budget.route_authors(str::to_owned).unwrap();
        assert!(BudgetStore::load(&budget.path).unwrap().authors.is_empty());

        budget.try_charge("shared", 2.0).unwrap();
        budget.try_charge("session-deleted", 3.0).unwrap();
        let until = now_secs() + 60;
        budget.suspend("session-paused", until).unwrap();
        budget.route_authors(str::to_owned).unwrap();
        let first = std::fs::read(&budget.path).unwrap();
        budget.route_authors(str::to_owned).unwrap();
        assert_eq!(std::fs::read(&budget.path).unwrap(), first);

        let persisted = BudgetStore::load(&budget.path).unwrap().authors;
        assert_eq!(persisted.len(), 1);
        assert_eq!(persisted["shared"].author, "shared");
        assert!((persisted["shared"].energy - (MAX_ENERGY - 5.0)).abs() < 0.05);
        assert_eq!(persisted["shared"].suspended_until, Some(until));
    }

    #[test]
    fn peek_energy_leaves_untracked_author_out_of_snapshot() {
        let tmp = TempDir::new().unwrap();
        let budget = BudgetStore::open(tmp.path()).unwrap();
        assert_eq!(budget.peek_energy("bot:untracked"), MAX_ENERGY);
        assert!(budget.file.authors.is_empty());
        assert!(!budget.path.exists());
    }

    #[test]
    fn automatic_digests_share_one_bucket_and_legacy_accounts_are_merged() {
        let tmp = TempDir::new().unwrap();
        let mut legacy = BudgetStore::open(tmp.path()).unwrap();
        legacy.try_charge("auto_digest:session-a", 2.0).unwrap();
        legacy.try_charge("auto_digest:session-b", 3.0).unwrap();
        legacy.try_charge("bot:bot_demo", 1.0).unwrap();
        let mut budget = BudgetStore::open(tmp.path()).unwrap();
        // What the two conversations spent is what the shared bucket spent.
        let energy = budget.current_energy("auto_digest:session-c");
        assert!((energy - (MAX_ENERGY - 5.0)).abs() < 0.01, "{energy}");
        assert!(budget.try_charge("auto_digest:session-c", 10.0).is_ok());
        assert!(matches!(
            budget.try_charge("auto_digest:session-d", 1.0).unwrap_err(),
            BudgetError::OutOfEnergy { .. }
        ));
        assert_eq!(
            budget
                .iter_authors()
                .iter()
                .filter(|(a, _)| a.starts_with("auto_digest"))
                .count(),
            1
        );
        // Other authors keep their own accounts.
        assert!((budget.current_energy("bot:bot_demo") - (MAX_ENERGY - 1.0)).abs() < 0.01);
        // A suspension of automatic admission covers every digest conversation.
        let now = now_secs();
        budget.suspend("auto_digest:session-a", now + 60).unwrap();
        assert!(matches!(
            budget.try_charge("auto_digest:session-z", 1.0).unwrap_err(),
            BudgetError::Suspended { .. }
        ));
        // A suspension that lies in the past does not block anything.
        budget.suspend("bot:bot_later", now - 1).unwrap();
        assert!(budget.try_charge("bot:bot_later", 1.0).is_ok());
    }

    #[test]
    fn refunds_match_what_each_kind_of_draft_cost() {
        assert_eq!(approve_refund(None), COST_PROPOSE);
        assert_eq!(approve_refund(Some("auto_digest")), COST_REVIEW);
        assert_eq!(approve_refund(Some("agent")), COST_REVIEW);
        assert!(COST_STAGED < COST_AUTO_COMMIT && COST_AUTO_COMMIT < COST_REVIEW);
        assert!(PENALTY_REVERT > COST_REVIEW);
        assert_eq!(SUSPEND_SECS, 24 * 3600);
    }

    #[test]
    fn iter_authors_returns_sorted_with_refilled_energy() {
        let tmp = TempDir::new().unwrap();
        let mut b = BudgetStore::open(tmp.path()).unwrap();
        b.try_charge("zebra", 1.0).unwrap();
        b.try_charge("alpha", 2.0).unwrap();
        b.try_charge("middle", 1.5).unwrap();

        let listed = b.iter_authors();
        assert_eq!(listed.len(), 3);
        // 字典序
        assert_eq!(listed[0].0, "alpha");
        assert_eq!(listed[1].0, "middle");
        assert_eq!(listed[2].0, "zebra");
        // 能量值近似(允许微小回血)
        assert!((listed[0].1 - (MAX_ENERGY - 2.0)).abs() < 0.01);
        assert!((listed[1].1 - (MAX_ENERGY - 1.5)).abs() < 0.01);
        assert!((listed[2].1 - (MAX_ENERGY - 1.0)).abs() < 0.01);
    }
}
