use super::*;
use parking_lot::Mutex;

type Entry = (Instant, Arc<View>);

#[derive(Default)]
struct Directory {
    epoch: u64,
    repos: HashMap<PathBuf, Entry>,
    inventory: Option<(Instant, Vec<PathBuf>)>,
    refreshing: HashSet<Option<PathBuf>>,
}

impl Directory {
    fn primary(&self, path: &Path) -> PathBuf {
        if self.repos.contains_key(path) {
            return path.to_owned();
        }
        self.repos
            .iter()
            .find_map(|(primary, (_, view))| {
                view.repo
                    .listed
                    .iter()
                    .any(|entry| entry.path == path)
                    .then(|| primary.clone())
            })
            .unwrap_or_else(|| path.to_owned())
    }

    fn lookup(&self, repo: Option<&Path>) -> Option<(Instant, Vec<Arc<View>>)> {
        if let Some(path) = repo {
            let (at, view) = self.repos.get(&self.primary(path))?;
            return Some((*at, vec![view.clone()]));
        }
        let (at, keys) = self.inventory.as_ref()?;
        let mut rows = Vec::with_capacity(keys.len());
        for key in keys {
            rows.push(self.repos.get(key)?.1.clone());
        }
        Some((*at, rows))
    }

    fn insert(&mut self, view: Arc<View>) {
        let key = view.repo.primary_path.clone();
        if self.repos.len() >= MAX_CANDIDATES + 32 && !self.repos.contains_key(&key) {
            self.repos.retain(|key, _| {
                self.inventory
                    .as_ref()
                    .is_some_and(|(_, keys)| keys.contains(key))
            });
        }
        self.repos.insert(key, (Instant::now(), view));
    }
}

#[derive(Default)]
pub(in crate::messaging) struct Cache {
    directory: Mutex<Directory>,
    // Never held by invalidation: a scan itself takes LEDGER_GATE. Serializing
    // misses also bounds Git parallelism across global and linked-path aliases.
    scan: Mutex<()>,
}

impl Cache {
    #[cfg(test)]
    pub(super) fn expire(&self) {
        let mut dir = self.directory.lock();
        for (at, _) in dir.repos.values_mut() {
            *at -= VIEW_TTL;
        }
        if let Some((at, _)) = &mut dir.inventory {
            *at -= VIEW_TTL;
        }
    }

    pub(super) fn invalidate(&self, primary: &Path) {
        let mut dir = self.directory.lock();
        dir.epoch += 1;
        dir.repos.remove(primary);
        if let Some((_, keys)) = &mut dir.inventory {
            if !keys.iter().any(|key| key == primary) && keys.len() < MAX_CANDIDATES {
                keys.push(primary.to_owned());
            }
        }
    }

    pub(super) fn ledger_changed(&self, before: &Value, after: &Value) {
        let mut changed = HashSet::new();
        for table in ["repos", "worktrees", "removals"] {
            for (a, b) in [(before, after), (after, before)] {
                for (key, row) in a[table].as_object().into_iter().flatten() {
                    if row != &b[table][key] {
                        if let Some(path) = row["primary_path"]
                            .as_str()
                            .or_else(|| row["repo_dir"].as_str())
                        {
                            changed.insert(Path::new(path));
                        }
                    }
                }
            }
        }
        for primary in changed {
            self.invalidate(primary);
        }
    }

    pub(super) fn read(
        &self,
        hub: &Hub,
        repo: Option<&Path>,
        force: bool,
        background: Option<&Arc<Hub>>,
    ) -> Result<Vec<Arc<View>>> {
        let key = repo.map(|path| {
            let path = normal(path);
            // Sessions may point into subdirectories of the same checkout.
            if !path.is_dir() {
                return path;
            }
            path.ancestors()
                .find(|dir| {
                    dir.join(".git").exists()
                        || (dir.join("HEAD").is_file() && dir.join("objects").is_dir())
                })
                .unwrap_or(&path)
                .to_owned()
        });
        let repo = key.as_deref();
        if !force {
            let mut dir = self.directory.lock();
            if let Some((at, rows)) = dir.lookup(repo) {
                if at.elapsed() < VIEW_TTL {
                    return Ok(rows);
                }
                // Keep serving the previous global inventory while its expensive
                // repository discovery runs. Scoped reads retain the shorter
                // stale window and mutations still evict affected rows.
                let stale_window = if repo.is_none() { VIEW_TTL * 5 } else { VIEW_TTL * 2 };
                if let Some(hub) = background.filter(|_| at.elapsed() < stale_window) {
                    let key = repo.map(|path| dir.primary(path));
                    if dir.refreshing.insert(key.clone()) {
                        let hub = hub.clone();
                        tokio::task::spawn_blocking(move || {
                            if let Err(error) =
                                hub.worktree_cache.read(&hub, key.as_deref(), false, None)
                            {
                                tracing::debug!(%error, "worktree background refresh failed");
                            }
                            hub.worktree_cache.directory.lock().refreshing.remove(&key);
                        });
                    }
                    return Ok(rows);
                }
            }
        }
        let _scan = self.scan.lock();
        let (epoch, cache, idle) = loop {
            let dir = self.directory.lock();
            // A scan completed while we waited may itself have been incremental.
            // A force request must always take a new status in every checkout.
            if force {
                break (dir.epoch, ScanCaches::default(), HashMap::new());
            }
            if let Some((at, rows)) = dir.lookup(repo) {
                if at.elapsed() < VIEW_TTL {
                    return Ok(rows);
                }
            }
            let missing = dir
                .inventory
                .as_ref()
                .filter(|(at, _)| repo.is_none() && at.elapsed() < VIEW_TTL)
                .and_then(|(_, keys)| keys.iter().find(|key| !dir.repos.contains_key(*key)));
            let Some(primary) = missing.cloned() else {
                // Watermarks live on the published view. An epoch mismatch
                // therefore discards both the view and its status evidence.
                let primary = repo.map(|path| dir.primary(path));
                let previous = dir
                    .repos
                    .iter()
                    .filter(|(key, _)| primary.as_ref().is_none_or(|p| p == *key))
                    .flat_map(|(_, (_, view))| &view.repo.listed)
                    .filter_map(|entry| Some((entry.path.clone(), entry.status.get()?.clone())))
                    .collect();
                // Only global polling may defer cold repositories. Keep the
                // original timestamp so an explicit read still sees expiry.
                let idle = dir.repos.iter()
                    .filter(|(_, (at, _))| repo.is_none() && at.elapsed() < VIEW_TTL * 5)
                    .map(|(key, entry)| (key.clone(), entry.clone()))
                    .collect();
                break (dir.epoch, ScanCaches { previous }, idle);
            };
            let epoch = dir.epoch;
            drop(dir);
            // A mutation evicts just that repository. Keep the original discovery
            // deadline so frequent edits cannot postpone external change detection.
            let fresh = read_views(hub, Some(&primary), Some(&ScanCaches::default()));
            let mut dir = self.directory.lock();
            if epoch != dir.epoch {
                continue;
            }
            match fresh {
                Ok(mut views)
                    if views
                        .first()
                        .is_some_and(|v| v.repo.primary_path == primary) =>
                {
                    dir.insert(Arc::new(views.remove(0)));
                }
                _ => {
                    if let Some((_, keys)) = &mut dir.inventory {
                        keys.retain(|key| key != &primary);
                    }
                }
            }
        };
        let mut reused = HashMap::new();
        let mut order = HashMap::new();
        let fresh = scan_repositories(hub, repo, Some(&cache), &mut vec![], None, |paths, live| {
            if idle.is_empty() {
                return;
            }
            let mut cold = HashMap::new();
            for (primary, (at, view)) in &idle {
                if view.worktrees.iter().any(|w| w.session_online
                    || live.online(w.owner_session_id.as_deref(), Path::new(&w.path))) {
                    continue;
                }
                for entry in &view.repo.listed {
                    cold.insert(&entry.path, (primary, *at, view));
                }
            }
            for (i, path) in paths.iter().enumerate() {
                order.insert(path.clone(), i);
            }
            paths.retain(|path| {
                let Some(&(primary, at, view)) = cold.get(path) else { return true };
                reused.insert(primary.clone(), (at, view.clone()));
                false
            });
        })?;
        // A new linked checkout may have rediscovered a cached primary.
        for view in &fresh {
            reused.remove(&view.repo.primary_path);
        }
        let mut rows: Vec<_> = fresh.into_iter().map(Arc::new).collect();
        if !reused.is_empty() {
            rows.extend(reused.values().map(|(_, view)| view.clone()));
            rows.sort_by_cached_key(|view| view.repo.listed.iter()
                .filter_map(|entry| order.get(&entry.path)).min().copied());
        }
        let mut dir = self.directory.lock();
        if epoch == dir.epoch {
            if repo.is_none() {
                dir.repos.clear();
                dir.inventory = Some((
                    Instant::now(),
                    rows.iter().map(|v| v.repo.primary_path.clone()).collect(),
                ));
            }
            for view in rows.iter() {
                if let Some(entry) = reused.remove(&view.repo.primary_path) {
                    dir.repos.insert(view.repo.primary_path.clone(), entry);
                } else {
                    dir.insert(view.clone());
                }
            }
        }
        Ok(rows)
    }
}
