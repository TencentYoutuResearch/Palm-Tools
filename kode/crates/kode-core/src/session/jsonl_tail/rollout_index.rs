//! One filename walk for live and archived rollouts. Only pay for reading
//! session_meta when neither kind of filename identifies the conversation.
use super::codex_session_meta_id;
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant, SystemTime},
};

const MISS_TTL: Duration = Duration::from_secs(2);

#[derive(Default)]
struct Index {
    listed: Option<Instant>,
    paths: Vec<PathBuf>,
    names: HashMap<(uuid::Uuid, bool), usize>,
    metadata: HashMap<String, usize>,
    checked: usize,
    headers: HashMap<PathBuf, (SystemTime, u64, String)>,
}

impl Index {
    fn walk(&mut self, root: &Path) {
        let Ok(entries) = fs::read_dir(root) else {
            return;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                self.walk(&entry.path());
            } else if kind.is_file() {
                let name = entry.file_name();
                let Some(name) = name.to_str() else { continue };
                let zipped = name.ends_with(".jsonl.zst");
                let Some(stem) = name.strip_suffix(if zipped { ".jsonl.zst" } else { ".jsonl" })
                else {
                    continue;
                };
                if let Some(id) = stem
                    .get(stem.len().saturating_sub(36)..)
                    .filter(|s| s.len() == 36)
                    .and_then(|s| uuid::Uuid::parse_str(s).ok())
                {
                    self.names.entry((id, zipped)).or_insert(self.paths.len());
                }
                self.paths.push(entry.path());
            }
        }
    }

    fn filename(&self, id: &str, zipped: bool) -> Option<usize> {
        if id.len() == 36 {
            if let Ok(uuid) = uuid::Uuid::parse_str(id) {
                return self.names.get(&(uuid, zipped)).copied();
            }
        }
        // Preserve suffix lookup for older non-UUID ids.
        let suffix = format!("{id}.jsonl{}", if zipped { ".zst" } else { "" });
        self.paths.iter().position(|p| {
            p.file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|name| name.ends_with(&suffix))
        })
    }

    fn by_header(&mut self, id: &str) -> Option<usize> {
        if let Some(&i) = self.metadata.get(id) {
            return Some(i);
        }
        while self.checked < self.paths.len() {
            let i = self.checked;
            self.checked += 1;
            let path = &self.paths[i];
            if path.extension().is_some_and(|e| e == "zst") {
                continue;
            }
            let stamp = fs::metadata(path)
                .ok()
                .and_then(|m| Some((m.modified().ok()?, m.len())));
            let cached = self
                .headers
                .get(path)
                .filter(|(mtime, len, _)| Some((*mtime, *len)) == stamp);
            let key = if let Some((_, _, key)) = cached {
                key.clone()
            } else {
                let Some(key) = codex_session_meta_id(path) else {
                    continue;
                };
                if let Some((mtime, len)) = stamp {
                    self.headers.insert(path.clone(), (mtime, len, key.clone()));
                }
                key
            };
            let found = key == id;
            self.metadata.entry(key).or_insert(i);
            if found {
                return Some(i);
            }
        }
        None
    }

    fn lookup(&mut self, root: &Path, id: &str, zipped: bool) -> Option<PathBuf> {
        // An exact positive hit is cheap to validate. A miss (including an
        // exhausted header cursor) expires quickly, even in a nested day dir.
        if let Some(i) = self.filename(id, zipped) {
            if self.paths[i].is_file() {
                return Some(self.paths[i].clone());
            }
            self.listed = None;
        }
        if self.listed.is_none_or(|at| at.elapsed() >= MISS_TTL) {
            let mut next = Self::default();
            next.walk(root);
            for path in &next.paths {
                if let Some(row) = self.headers.remove(path) {
                    next.headers.insert(path.clone(), row);
                }
            }
            next.listed = Some(Instant::now());
            *self = next;
        }
        let i = self.filename(id, zipped).or_else(|| {
            if zipped || self.filename(id, true).is_some() {
                return None;
            }
            self.by_header(id)
        })?;
        self.paths[i].is_file().then(|| self.paths[i].clone())
    }
}

pub(super) fn lookup(root: &Path, id: &str, zipped: bool) -> Option<PathBuf> {
    type Roots = HashMap<PathBuf, Arc<Mutex<Index>>>;
    static ROOTS: LazyLock<Mutex<Roots>> = LazyLock::new(Default::default);
    let slot = {
        let mut roots = ROOTS.lock().unwrap_or_else(|e| e.into_inner());
        if roots.len() >= 8 && !roots.contains_key(root) {
            roots.retain(|_, slot| Arc::strong_count(slot) > 1);
        }
        roots.entry(root.to_owned()).or_default().clone()
    };
    let mut index = slot.lock().unwrap_or_else(|e| e.into_inner());
    index.lookup(root, id, zipped)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_walk_lazy_headers_negative_expiry_and_removal() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let day = root.join("2026/09/01");
        fs::create_dir_all(&day).unwrap();
        let plain = day.join("old.jsonl");
        fs::write(
            &plain,
            r#"{"type":"session_meta","payload":{"id":"legacy"}}"#,
        )
        .unwrap();
        let archive = day.join("rollout-cold.jsonl.zst");
        fs::write(&archive, []).unwrap();
        let mut index = Index::default();
        assert_eq!(index.lookup(&root, "cold", false), None);
        assert_eq!(index.lookup(&root, "cold", true), Some(archive));
        assert_eq!(index.checked, 0);
        assert_eq!(index.lookup(&root, "legacy", false), Some(plain.clone()));
        assert_eq!(index.lookup(&root, "new", false), None);
        let at = index.listed;
        let new = day.join("rollout-new.jsonl");
        fs::write(&new, []).unwrap();
        assert_eq!(index.lookup(&root, "new", false), None);
        assert_eq!(index.listed, at);
        index.listed = Some(Instant::now() - MISS_TTL);
        assert_eq!(index.lookup(&root, "new", false), Some(new.clone()));
        fs::remove_file(new).unwrap();
        assert_eq!(index.lookup(&root, "new", false), None);
        fs::remove_dir_all(root).unwrap();
    }
}
