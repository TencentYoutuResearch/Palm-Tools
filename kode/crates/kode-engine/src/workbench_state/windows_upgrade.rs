//! Replace only the authenticated, desktop-owned workbench. The caller
//! checks ownership and build age before entering this module.
use std::{ffi::OsString, path::Path};

fn matches_service(
    args: &[OsString],
    actual: Option<&Path>,
    reported: &Path,
    config: &Path,
    token: &Path,
) -> bool {
    let has_path = |flag: &str, path: &Path| {
        args.windows(2)
            .any(|pair| pair[0] == flag && pair[1] == path.as_os_str())
    };
    args.get(1)
        .is_some_and(|arg| arg == "--kode-workbench-server")
        && has_path("--config", config)
        && has_path("--token-file", token)
        && actual.is_some_and(|exe| {
            exe == reported
                || exe
                    .canonicalize()
                    .ok()
                    .zip(reported.canonicalize().ok())
                    .is_some_and(|(a, b)| a == b)
        })
}

#[cfg(windows)]
pub(super) fn stop(pid: u32, exe: &Path, config: &Path, token: &Path) -> anyhow::Result<bool> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    use windows_sys::Win32::{
        Foundation::WAIT_OBJECT_0,
        System::Threading::{
            OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
            PROCESS_TERMINATE,
        },
    };

    // Pin the process before inspecting its command line. Never signal by
    // image name or re-open a PID that could have been recycled.
    let raw = unsafe { OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, 0, pid) };
    if raw.is_null() {
        tracing::warn!(pid, "cannot open old workbench, deferring upgrade");
        return Ok(false);
    }
    // SAFETY: OpenProcess returned a new non-null handle owned by this call.
    let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
    let id = Pid::from_u32(pid);
    let mut system = System::new();
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
    // Windows has no SIGINT for this hidden service. Defer a forced stop
    // while a terminal or command is still attached.
    if system.processes().values().any(|p| p.parent() == Some(id)) {
        tracing::info!(
            pid,
            "deferring workbench upgrade while child processes are active"
        );
        return Ok(false);
    }
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[id]),
        true,
        ProcessRefreshKind::nothing()
            .with_cmd(UpdateKind::Always)
            .with_exe(UpdateKind::Always),
    );
    let Some(process) = system.process(id) else {
        return Ok(false);
    };
    if !matches_service(process.cmd(), process.exe(), exe, config, token) {
        tracing::warn!(
            pid,
            "workbench process identity mismatch, deferring upgrade"
        );
        return Ok(false);
    }
    tracing::info!(pid, "replacing older Windows workbench");
    // SAFETY: the owned process handle remains valid through both operations.
    unsafe {
        if TerminateProcess(handle.as_raw_handle(), 0) == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        if WaitForSingleObject(handle.as_raw_handle(), 5000) != WAIT_OBJECT_0 {
            anyhow::bail!("old workbench did not exit within five seconds");
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_the_exact_service_role_and_both_identity_files() {
        let args = [
            "kode.exe",
            "--kode-workbench-server",
            "--config",
            "my config",
            "--token-file",
            "token",
        ]
        .map(OsString::from);
        let matches = |args: &[OsString], actual: Option<&Path>| {
            matches_service(
                args,
                actual,
                Path::new("kode.exe"),
                Path::new("my config"),
                Path::new("token"),
            )
        };
        let exe = Some(Path::new("kode.exe"));
        assert!(matches(&args, exe));
        assert!(!matches(&args, None));
        assert!(!matches(&args, Some(Path::new("other.exe"))));
        for (index, value) in [(1, "headless"), (3, "other config"), (5, "other token")] {
            let mut changed = args.clone();
            changed[index] = value.into();
            assert!(!matches(&changed, exe));
        }
    }
}
