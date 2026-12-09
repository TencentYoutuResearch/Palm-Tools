//! New checkouts are clean by design: ignored files and heavyweight caches
//! have to be brought in explicitly (§6 of
//! `docs/arch/worktree-lifecycle.md`).
//!
//! `.worktreeinclude` in the primary checkout names literal, gitignored paths
//! to copy; `.kode/worktree.json`'s `shared_directories` names gitignored
//! directories to symlink back to the primary checkout. Materialization is
//! best-effort: every problem is reported in the result, never fatal to the
//! creation that called it.
use super::*;
use std::ffi::CString;
use std::path::Component;

const BUDGET_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const BUDGET_ENTRIES: u64 = 50_000;
const MAX_SHARED: usize = 100;

fn skip(skipped: &mut Vec<Value>, path: &str, reason: &str) {
    tracing::debug!(path, reason, "worktree materialize skipped");
    skipped.push(json!({"path": path, "reason": reason}));
}

/// One literal, repository-relative path. Globs and negation are deliberately
/// not supported: the copied set must be predictable.
fn literal(line: &str, skipped: &mut Vec<Value>) -> Option<PathBuf> {
    let text = line.trim();
    if text.is_empty() || text.starts_with('#') {
        return None;
    }
    let path = text.trim_end_matches('/');
    if path.starts_with('!') || path.chars().any(|c| matches!(c, '*' | '?' | '[' | ']')) {
        tracing::warn!(path, "worktree include glob/negation not supported");
        skip(skipped, path, "glob_or_negation");
        return None;
    }
    let relative = Path::new(path);
    if relative.is_absolute()
        || relative
            .components()
            .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
    {
        skip(skipped, path, "unsafe_path");
        return None;
    }
    Some(relative.to_path_buf())
}

fn lines(primary: &Path, name: &str) -> Vec<String> {
    std::fs::read_to_string(primary.join(name))
        .map(|text| text.lines().map(str::to_owned).collect())
        .unwrap_or_default()
}

fn ignored(primary: &Path, relative: &Path) -> bool {
    let text = relative.to_string_lossy();
    run(primary, &["check-ignore", "-q", "--", &text]).is_ok_and(|out| out.ok())
}

/// `(bytes, entries)` below the caps, or `None` when the tree is too large.
pub(super) fn measure(source: &Path, cap_bytes: u64, cap_entries: u64) -> Option<(u64, u64)> {
    let mut stack = vec![source.to_path_buf()];
    let mut bytes: u64 = 0;
    let mut entries: u64 = 0;
    while let Some(path) = stack.pop() {
        entries += 1;
        if entries > cap_entries {
            return None;
        }
        let meta = std::fs::symlink_metadata(&path).ok()?;
        if meta.is_dir() {
            for entry in std::fs::read_dir(&path).ok()?.flatten() {
                stack.push(entry.path());
            }
        } else if meta.is_file() {
            bytes = bytes.saturating_add(meta.len());
            if bytes > cap_bytes {
                return None;
            }
        }
    }
    Some((bytes, entries))
}

#[cfg(target_os = "macos")]
fn copy_file(source: &Path, target: &Path) -> Result<()> {
    use std::os::unix::ffi::OsStrExt;
    let (Ok(from), Ok(to)) = (
        CString::new(source.as_os_str().as_bytes()),
        CString::new(target.as_os_str().as_bytes()),
    ) else {
        std::fs::copy(source, target)?;
        return Ok(());
    };
    // APFS clonefile is instant for .env-like files and large caches; on a
    // non-APFS volume it fails and we fall back to an ordinary copy.
    if unsafe { libc::clonefile(from.as_ptr(), to.as_ptr(), 0) } != 0 {
        std::fs::copy(source, target)?;
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn copy_file(source: &Path, target: &Path) -> Result<()> {
    std::fs::copy(source, target)?;
    Ok(())
}

fn copy_tree(source: &Path, target: &Path) -> Result<()> {
    let meta = std::fs::symlink_metadata(source)?;
    if meta.is_dir() {
        std::fs::create_dir_all(target)?;
        for entry in std::fs::read_dir(source)?.flatten() {
            copy_tree(&entry.path(), &target.join(entry.file_name()))?;
        }
    } else if meta.is_file() {
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        copy_file(source, target)?;
    }
    Ok(())
}

/// Windows junctions do not need developer mode; symlinks are the fallback.
#[cfg(windows)]
fn link(source: &Path, target: &Path) -> Result<()> {
    let out = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(target)
        .arg(source)
        .output()?;
    if !out.status.success() {
        std::os::windows::fs::symlink_dir(source, target)?;
    }
    Ok(())
}

#[cfg(unix)]
fn link(source: &Path, target: &Path) -> Result<()> {
    Ok(std::os::unix::fs::symlink(source, target)?)
}

/// Materialize a freshly created checkout. Never returns an error: callers
/// attach this report to the creation response.
pub(super) fn materialize(primary: &Path, worktree: &Path) -> Value {
    let mut copied: Vec<Value> = vec![];
    let mut linked: Vec<Value> = vec![];
    let mut skipped: Vec<Value> = vec![];
    let mut used_bytes = 0;
    let mut used_entries = 0;
    for line in lines(primary, ".worktreeinclude") {
        let Some(relative) = literal(&line, &mut skipped) else {
            continue;
        };
        let name = relative.to_string_lossy().into_owned();
        let source = primary.join(&relative);
        let target = worktree.join(&relative);
        if !source.exists() {
            skip(&mut skipped, &name, "missing");
            continue;
        }
        if !ignored(primary, &relative) {
            skip(&mut skipped, &name, "not_ignored");
            continue;
        }
        let Some((bytes, entries)) = measure(
            &source,
            BUDGET_BYTES.saturating_sub(used_bytes),
            BUDGET_ENTRIES.saturating_sub(used_entries),
        ) else {
            tracing::warn!(path = %name, "worktree include exceeds the materialize budget");
            skip(&mut skipped, &name, "budget");
            continue;
        };
        if target.exists() || std::fs::symlink_metadata(&target).is_ok() {
            skip(&mut skipped, &name, "destination_exists");
            continue;
        }
        match copy_tree(&source, &target) {
            Ok(()) => {
                used_bytes = used_bytes.saturating_add(bytes);
                used_entries = used_entries.saturating_add(entries);
                copied.push(json!(name));
            }
            Err(error) => {
                tracing::warn!(path = %name, %error, "worktree include copy failed");
                skip(&mut skipped, &name, "copy_failed");
            }
        }
    }
    let config = std::fs::read_to_string(primary.join(".kode/worktree.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok());
    let shared: Vec<Value> = config
        .as_ref()
        .and_then(|v| v.pointer("/shared_directories"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if shared.len() > MAX_SHARED {
        tracing::warn!(
            count = shared.len(),
            "shared_directories capped at {MAX_SHARED}"
        );
    }
    for (index, value) in shared.into_iter().take(MAX_SHARED).enumerate() {
        let Some(text) = value.as_str().map(str::to_owned) else {
            skip(
                &mut skipped,
                &format!("shared_directories[{index}]"),
                "invalid_entry",
            );
            continue;
        };
        let Some(relative) = literal(&text, &mut skipped) else {
            continue;
        };
        let name = relative.to_string_lossy().into_owned();
        let source = primary.join(&relative);
        let target = worktree.join(&relative);
        if !source.is_dir() {
            skip(&mut skipped, &name, "missing_or_not_directory");
            continue;
        }
        if !ignored(primary, &relative) || !ignored(worktree, &relative) {
            // A trailing-slash gitignore pattern ignores the directory but
            // not the symlink replacing it; linking would dirty the checkout.
            skip(&mut skipped, &name, "link_not_ignored");
            continue;
        }
        if target.exists() || std::fs::symlink_metadata(&target).is_ok() {
            skip(&mut skipped, &name, "destination_exists");
            continue;
        }
        if let Some(parent) = target.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        match link(&source, &target) {
            Ok(()) => linked.push(json!(name)),
            Err(error) => {
                tracing::warn!(path = %name, %error, "shared directory link failed");
                skip(&mut skipped, &name, "link_failed");
            }
        }
    }
    json!({"copied": copied, "linked": linked, "skipped": skipped})
}
