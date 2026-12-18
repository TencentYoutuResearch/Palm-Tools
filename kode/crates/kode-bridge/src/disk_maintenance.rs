//! Invoked on the existing delayed blocking maintenance worker.
use serde_json::{json, Value};
use std::{fs, path::Path, sync::Mutex, time::Duration};

static REPORT: Mutex<Value> = Mutex::new(Value::Null);
pub(crate) fn status() -> Value {
    REPORT.lock().unwrap().clone()
}

pub(crate) fn maintain(root: &Path) {
    if let Some(home) = dirs::home_dir() {
        prune(&home.join(".local/share/kode/staging"), true);
    }
    if let Some(data) = dirs::data_dir() {
        prune(&data.join("kode/backups"), false);
    }
    let report = artifacts(root);
    *REPORT.lock().unwrap() = report;
}

fn allowed(name: &str, staging: bool) -> bool {
    if staging {
        name.strip_prefix("Kode-")
            .and_then(|s| s.strip_suffix(".app"))
            .is_some_and(|s| {
                s.len() == 15
                    && s.bytes().enumerate().all(|(i, c)| {
                        if i == 8 {
                            c == b'-'
                        } else {
                            c.is_ascii_digit()
                        }
                    })
            })
    } else {
        name.strip_prefix("workbench.runtime-before-")
            .and_then(|s| s.strip_suffix(".sqlite"))
            .is_some_and(|s| matches!(s.len(), 8 | 14) && s.bytes().all(|c| c.is_ascii_digit()))
    }
}

fn prune(dir: &Path, staging: bool) {
    if !dir.is_absolute() || dir.ancestors().any(Path::is_symlink) {
        return;
    }
    let Ok(entries) = dir.read_dir() else { return };
    let Ok(exe) = std::env::current_exe().and_then(fs::canonicalize) else {
        return;
    };
    let mut files = vec![];
    for entry in entries.flatten() {
        let path = entry.path();
        if !allowed(&entry.file_name().to_string_lossy(), staging) {
            continue;
        }
        let Ok(meta) = path.symlink_metadata() else {
            continue;
        };
        if staging {
            if !meta.is_dir()
                || exe.starts_with(&path)
                || !path.join("Contents/Info.plist").is_file()
            {
                continue;
            }
        } else if !meta.is_file()
            || ["sqlite-wal", "sqlite-shm", "sqlite-journal"]
                .iter()
                .any(|ext| path.with_extension(ext).try_exists().unwrap_or(true))
        {
            continue;
        }
        if let Ok(time) = meta.modified() {
            files.push((time, path, meta.len()))
        }
    }
    files.sort_by_key(|x| std::cmp::Reverse(x.0));
    let mut total = 0u64;
    for (index, (time, path, len)) in files.into_iter().enumerate() {
        let age = time.elapsed().unwrap_or_default();
        let expired = age >= Duration::from_secs(86400 * if staging { 7 } else { 30 });
        let over = !staging
            && total.saturating_add(len) > 512 * 1024 * 1024
            && age >= Duration::from_secs(86400);
        if index == 0 || !(expired || over) {
            total = total.saturating_add(len);
            continue;
        }
        if path.is_symlink() || path.metadata().and_then(|m| m.modified()).ok() != Some(time) {
            continue;
        }
        let result = if staging {
            fs::remove_dir_all(path)
        } else {
            fs::remove_file(path)
        };
        if let Err(error) = result {
            tracing::warn!(%error,"failed to remove old Kode artifact")
        }
    }
}

// Bound traversal even for a root configured to a very large directory.
fn artifacts(root: &Path) -> Value {
    let mut stack = vec![(root.to_owned(), None, 0)];
    let mut sizes = [0u64; 2];
    let mut budget = 500000;
    let mut partial = false;
    'scan: while let Some((path, kind, depth)) = stack.pop() {
        if path.is_symlink() || depth > 64 {
            partial = true;
            continue;
        }
        let Ok(entries) = path.read_dir() else {
            partial = true;
            continue;
        };
        for entry in entries.flatten() {
            if budget == 0 {
                partial = true;
                break 'scan;
            }
            budget -= 1;
            let Ok(ty) = entry.file_type() else {
                partial = true;
                continue;
            };
            if ty.is_dir() {
                let nested = match entry.file_name().to_str() {
                    Some(".git") => continue,
                    Some("target") => kind.or(Some(0usize)),
                    Some("node_modules") => kind.or(Some(1)),
                    _ => kind,
                };
                stack.push((entry.path(), nested, depth + 1));
            } else if ty.is_file() {
                if let Some(i) = kind {
                    if let Ok(meta) = entry.metadata() {
                        sizes[i] = sizes[i].saturating_add(meta.len())
                    }
                }
            }
        }
    }
    let limit = 10u64 << 30;
    let warning = sizes[0].saturating_add(sizes[1]) >= limit;
    json!({"target_bytes":sizes[0],"node_modules_bytes":sizes[1],"partial":partial,
        "quota_bytes":limit,"warning":warning,"sampled_at_ms":crate::now_ms(),
        "advice":"Review inactive worktrees and verify generated files before running cargo clean or reinstalling dependencies. Preserve uncommitted changes."})
}

#[test]
fn cleanup_whitelist_and_disk_report() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    assert!(allowed("Kode-20261214-225451.app", true));
    assert!(!allowed("Kode-personal.app", true));
    assert!(!allowed("workbench.runtime-before-test.sqlite", false));
    for date in ["20261201", "20261202"] {
        let f =
            fs::File::create(root.join(format!("workbench.runtime-before-{date}.sqlite"))).unwrap();
        f.set_modified(std::time::UNIX_EPOCH + Duration::from_secs(date.parse().unwrap()))
            .unwrap();
    }
    prune(&root, false);
    assert!(root
        .join("workbench.runtime-before-20261202.sqlite")
        .exists());
    assert!(!root
        .join("workbench.runtime-before-20261201.sqlite")
        .exists());
    fs::create_dir_all(root.join("project/target/node_modules")).unwrap();
    fs::write(root.join("project/target/node_modules/file"), b"abc").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&root, root.join("node_modules")).unwrap();
    assert_eq!(artifacts(&root)["target_bytes"], 3);
    assert_eq!(artifacts(&root)["node_modules_bytes"], 0);
}
