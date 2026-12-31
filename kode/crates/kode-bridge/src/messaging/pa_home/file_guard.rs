use super::*;
const FILES: [&str; 3] = ["AGENT.md", "SOP.md", "pa.json"];
static LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

struct Guard(PathBuf);
impl Guard {
    fn lock(&self) -> Result<()> {
        let meta = fs::symlink_metadata(&self.0).map_err(io)?;
        if !meta.is_file() {
            return Err(bad("unsafe managed PA file"));
        }
        let mut p = meta.permissions();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if p.mode() & 0o777 == 0o444 {
                return Ok(());
            }
            p.set_mode(0o444);
        }
        #[cfg(not(unix))]
        p.set_readonly(true);
        fs::set_permissions(&self.0, p).map_err(io)
    }
}
impl Drop for Guard {
    fn drop(&mut self) {
        if self.0.exists() {
            if let Err(e) = self.lock() {
                tracing::error!(reason=%e.1,"PA relock failed");
            }
        }
    }
}

fn snapshot(name: &str) -> String {
    format!(".managed-{name}.sha256")
}
fn verify(dir: &Path, name: &str) -> Result<()> {
    let key = snapshot(name);
    let expected = bot_prompt::read_safe_rule_file(dir, dir, &key).map_err(io)?;
    if !dir.join(name).try_exists().map_err(io)? && expected.is_none() {
        return Ok(());
    }
    let actual = read(dir, name).map(|v| hash(&v));
    if let Some(expected) = expected {
        if actual.as_ref().ok() != Some(&expected) {
            tracing::error!(name, "PA file integrity mismatch");
            return Err(Error(
                StatusCode::CONFLICT,
                format!("Unauthorized change to {name}"),
            ));
        }
    } else {
        bot_prompt::write_if_changed_atomic(dir, &key, &actual?, None).map_err(io)?;
    }
    Guard(dir.join(name)).lock()
}
pub(super) fn inspect(dir: &Path) -> Result<()> {
    let _lock = LOCK.lock();
    for name in FILES {
        verify(dir, name)?;
    }
    Ok(())
}
pub(super) fn write(dir: &Path, name: &str, text: &str) -> Result<()> {
    let _lock = LOCK.lock();
    if !FILES.contains(&name) {
        bot_prompt::write_if_changed_atomic(dir, name, text, None).map_err(io)?;
        return Ok(());
    }
    verify(dir, name)?;
    let guard = Guard(dir.join(name));
    // Unix rename replaces a read-only inode without opening a writable window.
    #[cfg(windows)]
    if guard.0.exists() {
        let mut p = fs::metadata(&guard.0).map_err(io)?.permissions();
        p.set_readonly(false);
        fs::set_permissions(&guard.0, p).map_err(io)?;
    }
    bot_prompt::write_if_changed_atomic(dir, name, text, None).map_err(io)?;
    guard.lock()?;
    bot_prompt::write_if_changed_atomic(dir, &snapshot(name), &hash(text), None).map_err(io)?;
    Ok(())
}

// Only called after checkout of a validated, allowlisted PA Git tree.
pub(in crate::messaging) fn checked_out(dir: &Path, files: &[(&str, String)]) -> Result<()> {
    let _lock = LOCK.lock();
    for (name, digest) in files {
        if !FILES.contains(name) || hash(&read(dir, name)?) != *digest {
            return Err(bad("PA checkout changed"));
        }
        Guard(dir.join(name)).lock()?;
        bot_prompt::write_if_changed_atomic(dir, &snapshot(name), digest, None).map_err(io)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn replacement_is_detected_and_cannot_be_laundered_by_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().canonicalize().unwrap();
        write(&dir, "pa.json", "{}").unwrap();
        write(&dir, "pa.json", r#"{"name":"owner"}"#).unwrap();
        assert!(dir
            .join("pa.json")
            .metadata()
            .unwrap()
            .permissions()
            .readonly());
        #[cfg(unix)]
        {
            fs::write(dir.join("other"), "unapproved").unwrap();
            fs::rename(dir.join("other"), dir.join("pa.json")).unwrap();
            assert_eq!(inspect(&dir).unwrap_err().0, 409);
            assert!(write(&dir, "pa.json", "{}").is_err());
        }
    }
}
