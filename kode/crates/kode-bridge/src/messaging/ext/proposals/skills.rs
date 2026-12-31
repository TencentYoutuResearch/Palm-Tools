use super::*;
use anyhow::{ensure, Result};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

const CLIENTS: [&str; 4] = [".claude", ".agents", ".codebuddy", ".cursor"];
fn valid(s: &str) -> bool {
    s.len() <= 100
        && s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && !s.contains("..")
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}
fn plain_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir())
}
pub(super) type Catalog = BTreeMap<String, (PathBuf, bots::BotSkill)>;
#[cfg(test)]
thread_local! {pub(in crate::messaging::ext) static TEST_HOME: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };}
pub(super) fn catalog() -> Catalog {
    #[cfg(test)]
    if let Some(p) = TEST_HOME.with(|v| v.borrow().clone()) {
        return scan(&p);
    }
    dirs::home_dir().map(|p| scan(&p)).unwrap_or_default()
}
fn scan(home: &Path) -> Catalog {
    let mut out = Catalog::new();
    for source in [".agents", ".claude", ".kode"] {
        let base = home.join(source);
        let dir = base.join("skills");
        if !plain_dir(&base) || !plain_dir(&dir) {
            continue;
        }
        for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
            let slug = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            let file = path.join("SKILL.md");
            if !valid(&slug)
                || !plain_dir(&path)
                || !fs::symlink_metadata(&file).is_ok_and(|m| m.is_file() && m.len() < 1024 * 1024)
            {
                continue;
            }
            let Ok(doc) = fs::read_to_string(file) else {
                continue;
            };
            let field = |key: &str| {
                doc.lines()
                    .skip(1)
                    .take_while(|l| l.trim() != "---")
                    .find_map(|l| l.strip_prefix(key))
                    .map(|v| {
                        v.trim()
                            .trim_matches(['\'', '"'])
                            .chars()
                            .take(180)
                            .collect::<String>()
                    })
            };
            out.entry(slug.clone()).or_insert_with(|| {
                (
                    path,
                    bots::BotSkill {
                        name: field("name:").unwrap_or_else(|| slug.clone()),
                        description: field("description:"),
                        slug,
                        source: "local".into(),
                        inherit_to_children: false,
                    },
                )
            });
        }
    }
    out
}
pub(in crate::messaging::ext) fn available() -> Value {
    json!(catalog()
        .values()
        .map(|(_, s)| json!({"slug":s.slug,"description":s.description}))
        .collect::<Vec<_>>())
}
#[cfg(windows)]
use fs::remove_dir as unlink;
#[cfg(unix)]
use fs::remove_file as unlink;
#[cfg(unix)]
use std::os::unix::fs::symlink as link;
#[cfg(windows)]
use std::os::windows::fs::symlink_dir as link;

#[derive(Default)]
pub(super) struct Undo(pub Vec<(PathBuf, PathBuf, bool)>);
impl Drop for Undo {
    fn drop(&mut self) {
        for (p, t, added) in self.0.drain(..).rev() {
            if added {
                if fs::read_link(&p).ok() == Some(t) {
                    let _ = unlink(p);
                }
            } else {
                let _ = link(t, p);
            }
        }
    }
}
impl Undo {
    pub fn sync(
        &mut self,
        home: &Path,
        old: &[bots::BotSkill],
        new: &[bots::BotSkill],
        sources: &Catalog,
    ) -> Result<()> {
        ensure!(plain_dir(home), "Unsafe partner home");
        for (from, to, add) in [(new, old, false), (old, new, true)] {
            for skill in to.iter().filter(|s| !from.iter().any(|t| t.slug == s.slug)) {
                let target = &sources
                    .get(&skill.slug)
                    .ok_or_else(|| anyhow::anyhow!("Unknown local skill"))?
                    .0;
                for cli in CLIENTS {
                    let base = home.join(cli);
                    let dir = base.join("skills");
                    for d in [&base, &dir] {
                        if !d.try_exists()? && add {
                            fs::create_dir(d)?
                        }
                        ensure!(plain_dir(d), "Unsafe skill directory")
                    }
                    let p = dir.join(&skill.slug);
                    if add {
                        link(target, &p)?
                    } else {
                        ensure!(fs::read_link(&p)? == *target, "Unmanaged skill link");
                        unlink(&p)?
                    }
                    self.0.push((p, target.clone(), add));
                }
            }
        }
        Ok(())
    }
}
#[test]
fn safe_slugs() {
    for s in ["", "../evil", "a/b", "a\\b", "a..b", ".hidden"] {
        assert!(!valid(s))
    }
    assert!(valid("rust-review_2"));
}
