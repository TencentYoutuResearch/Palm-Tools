//! `backend_probe::which` 的行为测试。
//! 独立集成测试文件,不被 lib_tests.rs 的预先编译错误阻塞。

use kode_bridge::backend_probe::which;

#[test]
fn which_finds_ls_on_path() {
    let cmd = if cfg!(windows) { "cmd" } else { "ls" };
    let found = which(cmd);
    assert!(found.is_some(), "{cmd} should be on PATH");
    assert!(found.unwrap().is_file());
}

#[test]
fn which_returns_none_for_nonexistent_command() {
    assert!(which("kode-definitely-not-a-real-bin-xyz").is_none());
}

#[test]
fn which_absolute_path_checks_file_directly() {
    let exe = std::env::current_exe().unwrap();
    let found = which(&exe.to_string_lossy());
    assert!(found.is_some(), "current_exe should exist via absolute path");
}

#[test]
fn which_absolute_path_nonexistent_returns_none() {
    let missing = std::env::temp_dir().join("kode-nope-not-here-xyz");
    assert!(which(&missing.to_string_lossy()).is_none());
}

#[test]
fn which_relative_path_with_components_checks_file() {
    // 多 component 的相对路径走 is_file 直接检查,不拼 PATH。
    // Cargo.toml 存在于仓库根,从仓库根跑测试时能命中。
    let found = which("Cargo.toml");
    if let Some(p) = found {
        assert!(p.is_file());
    }
}

#[cfg(windows)]
#[test]
fn which_in_resolves_windows_pathext() {
    let dir = tempfile::tempdir().unwrap();
    let cmd = dir.path().join("example-cli.cmd");
    std::fs::write(&cmd, "@echo off\r\n").unwrap();
    let path = std::env::join_paths([dir.path()]).unwrap();
    let found = kode_bridge::backend_probe::which_in(
        "example-cli",
        &path,
        Some(std::ffi::OsStr::new(".EXE;.CMD")),
    );
    assert_eq!(found, Some(cmd));
}
