//! PtyHost:封装一个子进程的 PTY 主从端、读写句柄、reaper。

pub mod reader;

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::JoinHandle;

use anyhow::{Context, Result};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use tokio::sync::mpsc;

use crate::event::CoreEvent;
use crate::session::SessionId;

/// 写入端句柄(传给 App 用于 keyboard / mouse passthrough)
pub type PtyWriter = Arc<Mutex<Box<dyn Write + Send>>>;

pub struct PtyHost {
    pub master: Box<dyn MasterPty + Send>,
    pub writer: PtyWriter,
    /// 独立的 kill 句柄,clone 自 child,不依赖 child 锁,可以在 reaper 阻塞 wait 时安全 kill。
    pub killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    pub reader_join: Option<JoinHandle<()>>,
    pub reaper_join: Option<JoinHandle<()>>,
    pub size: PtySize,
    alive: Arc<AtomicBool>,
    pid: Option<u32>,
}

impl PtyHost {
    /// 启动子进程并接好读取线程 + 退出 reaper 线程。
    ///
    /// `cwd`:子进程的工作目录。**必须显式给**,不再隐式从 `std::env::current_dir()` 拿
    /// —— 那会把 kode 进程自身的 cwd 传给子进程(典型坑:`./run.sh dev` 时
    /// kode 的 cwd 是仓库根,codebuddy 会以为用户在编辑 kode 源码)。
    /// GUI 调用方负责决定语义(默认 $HOME / KODE_CWD env / 配置 / 未来由 UI 选)。
    ///
    /// `extra_env`:注入到子进程 env 的额外键值对(追加/覆盖,不清空父进程 env)。
    /// 典型用途:注入 `KODE_HOOK_SOCK` 让 hook command(`$KODE_HOOK_SOCK`)能定位 relay socket。
    pub fn spawn(
        id: SessionId,
        command: &str,
        args: &[String],
        size: PtySize,
        cwd: &std::path::Path,
        evt_tx: mpsc::UnboundedSender<CoreEvent>,
        extra_env: &[(String, String)],
    ) -> Result<Self> {
        let pty_system = native_pty_system();
        let pair = pty_system.openpty(size).context("openpty failed")?;

        let command_to_spawn = resolve_spawn_command(command);
        if command == "grok" && command_to_spawn == command {
            anyhow::bail!("Grok Build 2.x executable not found");
        }
        let mut cmd = CommandBuilder::new(command_to_spawn.as_str());
        for a in args {
            cmd.arg(a);
        }
        let cwd = simplify_windows_path(cwd);
        let cwd = cwd.as_path();
        cmd.cwd(cwd);
        // portable-pty 只 chdir,不改 PWD;从终端启动 kode 时子进程会继承启动目录的 PWD。
        // opencode 等按 $PWD 记录会话目录,必须和真实 cwd 一致。
        cmd.env("PWD", cwd);

        // A Kode PTY is an xterm-compatible terminal even when the outer
        // launcher is a GUI, CI process or nested agent session.
        sanitize_terminal_env(&mut cmd);

        // TUI 主题提示:cursor-agent / Claude `theme: auto` / OpenCode / bat / vim
        // 都会读这些变量。GUI 通过 extra_env 传入 Kode xterm 的真实 light/dark;
        // legacy TUI 则保留外层终端已经提供的提示。两边都没有时才默认 dark,
        // 避免子 CLI 的 OSC 11 探测在 PTY 转发链路上超时。
        apply_terminal_theme_env(&mut cmd, extra_env);

        // 注入调用方提供的额外 env(追加/覆盖,不清空父进程 env)。
        // 典型:KODE_HOOK_SOCK — hook command 里的 $KODE_HOOK_SOCK 引用此变量
        // 定位 relay socket,无需把含 PID 的动态路径写死进 settings.json。
        for (k, v) in extra_env {
            cmd.env(k, v);
        }

        if is_grok_command(Path::new(&command_to_spawn)) {
            if let Some(home) = home_dir_for_resolution() {
                let override_value = |key| extra_env.iter().find(|(name, _)| name == key)
                    .map(|(_, value)| std::ffi::OsString::from(value))
                    .or_else(|| std::env::var_os(key));
                for (key, value) in grok_launch_env(
                    &home, override_value("GROK_HOME").as_deref(),
                    override_value("GROK_AGENT_HOST_RUNTIME_DIR").as_deref(),
                ) {
                    cmd.env(key, value);
                }
            }
        }

        // locale 兜底:.app 双击启动时 launchd 不会注入 LANG/LC_*,git/grep 等会
        // 退化到 C/POSIX,把非 ASCII 字节转义成 \xxx 输出,xterm.js 按 UTF-8 解码
        // 后变成 � 乱码(从外部终端跑 `pnpm dev` 时正常,因为继承了 shell 的 LANG)。
        //
        // 策略:LC_ALL / LANG / LC_CTYPE 任何一个已存在就不动(尊重用户设置);
        // 全都缺失时才注入 LANG=en_US.UTF-8(macOS 系统自带,Linux 通常也有)。
        let has_locale = std::env::var_os("LC_ALL").is_some()
            || std::env::var_os("LANG").is_some()
            || std::env::var_os("LC_CTYPE").is_some();
        if !has_locale {
            cmd.env("LANG", "en_US.UTF-8");
        }

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .context("spawn child failed")?;
        let pid = child.process_id();

        // 在把 child move 进 reaper 之前,拿一个独立的 killer 句柄
        let killer = child.clone_killer();

        // master 的 reader/writer 必须从 master 上拿
        let reader = pair
            .master
            .try_clone_reader()
            .context("clone pty reader failed")?;
        let writer_box = pair
            .master
            .take_writer()
            .context("take pty writer failed")?;

        let writer: PtyWriter = Arc::new(Mutex::new(writer_box));
        let alive = Arc::new(AtomicBool::new(true));
        let reaper_alive = Arc::clone(&alive);

        // 阻塞读线程
        let reader_join = reader::spawn_reader(id, reader, evt_tx.clone());

        // reaper:等子进程退出,通知 App
        // child 直接 move 进 reaper 线程(不再共享),wait 不会阻塞外部
        let reaper_join = std::thread::spawn(move || {
            let code = loop {
                match child.try_wait() {
                    Ok(Some(status)) => break status.exit_code() as i32,
                    Ok(None) => std::thread::sleep(std::time::Duration::from_millis(250)),
                    Err(_) => break -1,
                }
            };
            reaper_alive.store(false, Ordering::Release);
            let _ = evt_tx.send(CoreEvent::PtyExited {
                id,
                code: Some(code),
            });
        });

        Ok(Self {
            master: pair.master,
            writer,
            killer: Mutex::new(killer),
            reader_join: Some(reader_join),
            reaper_join: Some(reaper_join),
            size,
            alive,
            pid,
        })
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Acquire)
            && self.pid.is_none_or(process_is_alive)
    }

    /// 调整子进程的窗口尺寸(触发 SIGWINCH)
    pub fn resize(&mut self, cols: u16, rows: u16) -> Result<()> {
        let size = PtySize {
            cols,
            rows,
            pixel_width: 0,
            pixel_height: 0,
        };
        self.master.resize(size).context("pty resize failed")?;
        self.size = size;
        Ok(())
    }

    /// 写字节给子进程 stdin
    pub fn write_all(&self, bytes: &[u8]) -> Result<()> {
        let mut guard = self
            .writer
            .lock()
            .map_err(|_| anyhow::anyhow!("pty writer poisoned"))?;
        guard.write_all(bytes).context("pty write failed")?;
        guard.flush().ok();
        Ok(())
    }

    /// 强制 kill 子进程(用于退出时清理)
    pub fn kill(&self) {
        if let Ok(mut guard) = self.killer.lock() {
            let _ = guard.kill();
        }
    }
}

fn process_is_alive(pid: u32) -> bool {
    use sysinfo::{Pid, ProcessesToUpdate, System};

    let pid = Pid::from_u32(pid);
    let mut system = System::new();
    system.refresh_processes(ProcessesToUpdate::Some(&[pid]), false);
    system.process(pid).is_some()
}

/// Whether an inherited TERM value cannot describe the xterm-compatible PTY
/// that kode creates for its child process.
fn terminal_type_needs_fallback(term: Option<&std::ffi::OsStr>) -> bool {
    match term {
        None => true,
        Some(value) => {
            let value = value.to_string_lossy();
            value.is_empty() || value.eq_ignore_ascii_case("dumb")
        }
    }
}

/// Remove launcher-only terminal, CI, and nested agent session markers without
/// mutating the parent process. Apply before explicitly requested backend env.
pub fn sanitize_terminal_env(cmd: &mut CommandBuilder) {
    if terminal_type_needs_fallback(cmd.get_env("TERM")) {
        cmd.env("TERM", "xterm-256color");
    }
    if cmd.get_env("COLORTERM").is_none_or(|value| value.is_empty()) {
        cmd.env("COLORTERM", "truecolor");
    }
    cmd.env_remove("NO_COLOR");
    // `CI=1` (e.g. inherited from dsh's pnpm launcher or an agent runner)
    // causes Node `supports-color` / Chalk / Ink / Claude Code to disable all
    // ANSI colors even in an interactive xterm-256color PTY.
    cmd.env_remove("CI");
    if cmd.get_env("FORCE_COLOR").is_some_and(|value| {
        let value = value.to_string_lossy();
        value.is_empty() || value == "0" || value.eq_ignore_ascii_case("false")
    }) {
        cmd.env_remove("FORCE_COLOR");
    }
    for marker in [
        "AI_AGENT",
        "CODEX_CI",
        "CODEX_SESSION_ID",
        "CODEX_THREAD_ID",
        "CODEX_TOOL_CALL_ID",
        "CODEX_MANAGED_BY_NPM",
        "CODEX_MANAGED_PACKAGE_ROOT",
        "CODEX_VERSION",
        "CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS",
        "CLAUDE_CODE_CHILD_SESSION",
        "CLAUDECODE",
        "CLAUDE_CODE_SESSION_ID",
        "CLAUDE_CODE_ENTRYPOINT",
        "CLAUDE_CODE_SESSION_ATTENDED",
        "CLAUDE_CODE_MESSAGING_SOCKET",
        "CLAUDE_CODE_MESSAGING_TOKEN",
        "CLAUDE_PID",
        "CLAUDE_AGENT_SDK_VERSION",
    ] {
        cmd.env_remove(marker);
    }
    let prefixed: Vec<std::ffi::OsString> = cmd
        .iter_extra_env_as_str()
        .filter_map(|(k, _)| {
            k.to_ascii_uppercase()
                .starts_with("ANTIGRAVITY_")
                .then(|| std::ffi::OsString::from(k))
        })
        .chain(std::env::vars_os().filter_map(|(k, _)| {
            k.to_string_lossy()
                .to_ascii_uppercase()
                .starts_with("ANTIGRAVITY_")
                .then_some(k)
        }))
        .collect();
    for key in prefixed {
        cmd.env_remove(key);
    }
}

/// Parse a theme hint from spawn IPC / env (`"dark"` / `"light"`).
pub fn parse_term_theme(value: Option<&str>) -> Option<bool> {
    match value.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("dark") => Some(true),
        Some("light") => Some(false),
        _ => None,
    }
}

/// Env vars that tell child TUIs the host terminal is dark or light.
///
/// - `TERM_THEME`: cursor-agent reads this first and skips its ~100ms OSC 11 probe.
/// - `COLORFGBG`: Claude Code `theme: auto`, OpenCode, vim, bat, delta read this
///   synchronously at startup (`15;0` = white on black, `0;15` = black on white).
pub fn terminal_theme_env(dark: bool) -> Vec<(String, String)> {
    if dark {
        vec![
            ("TERM_THEME".into(), "dark".into()),
            ("COLORFGBG".into(), "15;0".into()),
        ]
    } else {
        vec![
            ("TERM_THEME".into(), "light".into()),
            ("COLORFGBG".into(), "0;15".into()),
        ]
    }
}

/// Stamp default dark theme hints unless the parent env or `extra_env` already
/// set the same keys. GUI's explicit `extra_env` is applied after this helper
/// and therefore remains authoritative.
pub fn apply_terminal_theme_env(cmd: &mut CommandBuilder, extra_env: &[(String, String)]) {
    for (k, v) in terminal_theme_env(true) {
        if cmd.get_env(&k).is_none() && !extra_env.iter().any(|(ek, _)| ek == &k) {
            cmd.env(&k, &v);
        }
    }
}

/// 去掉 Windows `canonicalize` 产出的 `\\?\` verbatim 前缀(能安全去掉时)。
///
/// npm 安装的 CLI 在 Windows 上是 `.cmd` shim,由 cmd.exe 执行;cmd.exe 不支持把
/// `\\?\C:\...` 当作当前目录,会提示 "UNC paths are not supported" 并退回
/// `C:\Windows`。所有交给子进程的 cwd 都要先过这里。非 Windows 上原样返回。
pub fn simplify_windows_path(path: &Path) -> PathBuf {
    dunce::simplified(path).to_path_buf()
}

pub fn resolve_spawn_command(command: &str) -> String {
    if command.contains('/') || command.contains('\\') {
        return command.to_string();
    }
    if command == "grok" {
        return find_grok(
            home_dir_for_resolution().as_deref(),
            std::env::var_os("GROK_HOME").as_deref(),
            std::env::var_os("PATH").as_deref(),
        )
        .map_or_else(|| command.to_owned(), |path| path.display().to_string());
    }
    if let Some(path) = which(command) {
        return path.display().to_string();
    }
    if command == "codebuddy" {
        for cand in codebuddy_fallback_paths() {
            if is_executable(&cand) {
                return cand.display().to_string();
            }
        }
    }
    if command == "codex" {
        for cand in codex_fallback_paths() {
            if is_executable(&cand) {
                return cand.display().to_string();
            }
        }
    }
    // 通用兜底(2026-08):cursor-agent 报过这个坑之后审计了其它预置 backend
    // (kimi / opencode / grok / kiro-cli 等)的官方安装脚本,发现它们同样倾向于
    // 把二进制放进 `~/.local/bin` 这个事实上的"用户级 bin 目录"约定,而不保证
    // 落在标准 Homebrew/npm 全局路径里。与其给每个新 backend 单独写一个
    // `<name>_fallback_paths()`(codebuddy/codex 因为还有额外特殊候选路径才
    // 那么写,继续保留),这里做一次通用兜底覆盖其余 backend:PATH 上找不到的
    // 任何命令,最后都试一次 `~/.local/bin/<command>`。新增预置 backend 不需要
    // 再改这个函数。
    if let Some(cand) = local_bin_fallback(command) {
        return cand.display().to_string();
    }
    command.to_string()
}

fn codebuddy_fallback_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(home) = dirs::home_dir() {
        let nvm_versions = home.join(".nvm").join("versions").join("node");
        if let Ok(entries) = std::fs::read_dir(&nvm_versions) {
            let mut versions: Vec<PathBuf> = entries
                .filter_map(Result::ok)
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect();
            versions.sort_by_key(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok());
            versions.reverse();
            for v in versions {
                paths.push(v.join("bin").join("codebuddy"));
            }
        }
        paths.push(home.join(".local").join("bin").join("codebuddy"));
    }
    paths
}

fn codex_fallback_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(p) = std::env::var_os("CODEX_CLI_PATH") {
        paths.push(PathBuf::from(p));
    }
    paths.push(PathBuf::from(
        "/Applications/Codex.app/Contents/Resources/codex",
    ));
    if let Some(home) = dirs::home_dir() {
        paths.push(home.join(".codex").join("bin").join("codex"));
    }
    paths
}

/// 通用 `~/.local/bin/<command>` 兜底,供 `codebuddy`/`codex` 之外的预置 backend
/// 共用(cursor-agent / kimi / opencode / grok / kiro-cli 等官方安装脚本都倾向
/// 把二进制放在这个目录)。找不到候选文件或非可执行时返回 `None`。
fn local_bin_fallback(command: &str) -> Option<PathBuf> {
    let dir = home_dir_for_resolution()?.join(".local").join("bin");
    command_candidates(&dir, command)
        .into_iter()
        .find(|cand| is_executable(cand))
}

fn home_dir_for_resolution() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
}

pub fn grok_launch_env(
    home: &Path,
    configured_home: Option<&std::ffi::OsStr>,
    configured_runtime: Option<&std::ffi::OsStr>,
) -> [(String, std::ffi::OsString); 2] {
    let root = configured_home.filter(|dir| !dir.is_empty()).map(PathBuf::from)
        .or_else(|| std::env::var_os("GROK_HOME").filter(|dir| !dir.is_empty()).map(PathBuf::from))
        .unwrap_or_else(|| home.join(".grok"));
    let runtime = configured_runtime.filter(|dir| !dir.is_empty()).map(std::ffi::OsString::from)
        .unwrap_or_else(|| root.join("runtime").into_os_string());
    [("GROK_HOME".into(), root.into_os_string()), ("GROK_AGENT_HOST_RUNTIME_DIR".into(), runtime)]
}

pub fn is_grok_command(command: &Path) -> bool {
    is_grok_command_in(command, None, None, None)
}

pub fn is_grok_command_in(
    command: &Path,
    path: Option<&std::ffi::OsStr>,
    grok_home: Option<&Path>,
    home: Option<&Path>,
) -> bool {
    match command.file_stem().and_then(|stem| stem.to_str()) {
        Some("grok" | "agent-host" | "gork") => true,
        Some("agent") => {
            let resolved = if command.components().count() == 1 {
                match path {
                    Some(path) => std::env::split_paths(path)
                        .flat_map(|dir| command_candidates(&dir, command.to_str().unwrap_or("agent")))
                        .find(|file| is_executable(file)),
                    None => Some(PathBuf::from(resolve_spawn_command(
                        command.to_str().unwrap_or("agent"),
                    ))),
                }
            } else {
                Some(command.to_owned())
            };
            resolved.and_then(|path| path.canonicalize().ok())
                .is_some_and(|path| is_grok_install(&path, grok_home, home))
        }
        _ => false,
    }
}

pub fn is_grok_install(path: &Path, grok_home: Option<&Path>, home: Option<&Path>) -> bool {
    let Some(parent) = path.parent() else { return false };
    let file = path.file_name().and_then(|name| name.to_str()).unwrap_or_default();
    if parent.ends_with("downloads") && file.starts_with("agent-host-2.") {
        return true;
    }
    if parent.ends_with("bin") && file.eq_ignore_ascii_case("agent-host.exe") {
        return true;
    }
    if !["grok.exe", "agent.exe", "gork.exe"].iter().any(|name| file.eq_ignore_ascii_case(name)) {
        return false;
    }
    let configured = std::env::var_os("GROK_HOME").filter(|dir| !dir.is_empty()).map(PathBuf::from);
    let default = home.map(Path::to_owned).or_else(home_dir_for_resolution).map(|home| home.join(".grok"));
    grok_home.filter(|dir| !dir.as_os_str().is_empty()).or(configured.as_deref()).or(default.as_deref())
        .and_then(|root| root.join("bin").canonicalize().ok())
        .is_some_and(|bin| bin == parent)
}

pub fn find_grok(
    home: Option<&Path>,
    grok_home: Option<&std::ffi::OsStr>,
    path: Option<&std::ffi::OsStr>,
) -> Option<PathBuf> {
    let grok_home_arg = grok_home;
    let grok_home = grok_home
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| home.map(|dir| dir.join(".grok")));
    let preferred = grok_home
        .map(|dir| dir.join("bin"))
        .into_iter()
        .chain(home.map(|dir| dir.join(".local/bin")));
    preferred.chain(path.into_iter().flat_map(std::env::split_paths))
        .flat_map(|dir| command_candidates(&dir, "grok"))
        .find(|candidate| {
            is_executable(candidate)
                && std::process::Command::new(candidate)
                    .envs(home.into_iter().flat_map(|home| grok_launch_env(
                        home, grok_home_arg, std::env::var_os("GROK_AGENT_HOST_RUNTIME_DIR").as_deref(),
                    )))
                    .arg("--version")
                    .stderr(std::process::Stdio::null())
                    .output()
                    .is_ok_and(|result| {
                        result.status.success()
                            && String::from_utf8_lossy(&result.stdout)
                                .split_whitespace()
                                .any(|word| {
                                    word.trim_start_matches('v').strip_prefix("2.").is_some_and(
                                        |rest| {
                                            rest.split_once('.').is_some_and(|(minor, patch)| {
                                                minor.parse::<u32>().is_ok()
                                                    && patch.parse::<u32>().is_ok()
                                            })
                                        },
                                    )
                                })
                    })
        })
}

fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        for cand in command_candidates(&dir, name) {
            if is_executable(&cand) {
                return Some(cand);
            }
        }
    }
    None
}

/// Windows CLI installations commonly expose npm commands as `*.cmd` shims,
/// while Unix installations use an extensionless executable. A GUI process
/// also tends to inherit a smaller PATH than an interactive shell, so resolve
/// the platform launchers here before spawning the PTY.
fn command_candidates(dir: &Path, name: &str) -> Vec<PathBuf> {
    #[cfg(windows)]
    if Path::new(name).extension().is_none() {
        // npm places a Unix shell script, a .cmd shim, and a .ps1 shim next
        // to each other. CreateProcessW cannot run the extensionless script;
        // use the Windows launcher first and never return the Unix shim.
        return ["cmd", "exe", "bat", "com"]
            .into_iter()
            .map(|ext| dir.join(format!("{name}.{ext}")))
            .collect();
    }
    vec![dir.join(name)]
}

fn is_executable(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

impl Drop for PtyHost {
    fn drop(&mut self) {
        // 兜底:确保子进程不会变僵尸
        self.kill();
        // 关闭 master 会让 reader 线程的 read 返回 EOF 自然退出
        // 不主动 join,避免 Drop 阻塞
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::time::timeout;

    #[cfg(windows)]
    fn shell_command() -> &'static str {
        "powershell.exe"
    }

    #[cfg(windows)]
    fn shell_args(script: &str) -> Vec<String> {
        vec!["-NoProfile".into(), "-Command".into(), script.into()]
    }

    #[cfg(not(windows))]
    fn shell_command() -> &'static str {
        "bash"
    }

    #[cfg(not(windows))]
    fn shell_args(script: &str) -> Vec<String> {
        vec!["-c".into(), script.into()]
    }

    #[cfg(windows)]
    #[test]
    fn child_cwd_drops_verbatim_prefix_that_cmd_exe_rejects() {
        let verbatim = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        assert!(verbatim.to_string_lossy().starts_with(r"\\?\"));
        let cwd = simplify_windows_path(&verbatim);
        assert!(!cwd.to_string_lossy().starts_with(r"\\?\"));
        assert!(cwd.is_dir());
    }

    #[test]
    fn terminal_type_falls_back_for_missing_empty_or_dumb_values() {
        assert!(terminal_type_needs_fallback(None));
        for value in ["", "dumb", "DUMB"] {
            assert!(terminal_type_needs_fallback(Some(std::ffi::OsStr::new(value))));
        }
        for value in ["xterm-256color", "vt100"] {
            assert!(!terminal_type_needs_fallback(Some(std::ffi::OsStr::new(value))));
        }
    }

    #[test]
    fn sanitizes_inherited_terminal_and_nested_session_env() {
        for disabled in ["", "0", "false", "FALSE"] {
            let mut cmd = CommandBuilder::new("fixture");
            for (key, value) in [
                ("TERM", "dumb"),
                ("COLORTERM", ""),
                ("NO_COLOR", "1"),
                ("CI", "1"),
                ("CODEX_CI", "1"),
                ("AI_AGENT", "claude-code"),
                ("CODEX_SESSION_ID", "fixture"),
                ("CODEX_THREAD_ID", "fixture"),
                ("ANTIGRAVITY_AGENT", "1"),
                ("FORCE_COLOR", disabled),
                ("CLAUDE_CODE_CHILD_SESSION", "1"),
                ("CLAUDECODE", "1"),
                ("CLAUDE_CODE_SESSION_ID", "fixture"),
                ("CLAUDE_CODE_ENTRYPOINT", "sdk-ts"),
                ("CLAUDE_CODE_SESSION_ATTENDED", "0"),
                ("CLAUDE_CODE_MESSAGING_SOCKET", "fixture"),
                ("CLAUDE_CODE_MESSAGING_TOKEN", "fixture"),
                ("CLAUDE_PID", "1"),
                ("CLAUDE_AGENT_SDK_VERSION", "fixture"),
                ("CLAUDE_CONFIG_DIR", "custom"),
                ("CLAUDE_CODE_AUTO_MODE_MODEL", "custom"),
            ] {
                cmd.env(key, value);
            }
            sanitize_terminal_env(&mut cmd);
            assert_eq!(cmd.get_env("TERM"), Some(std::ffi::OsStr::new("xterm-256color")));
            assert_eq!(cmd.get_env("COLORTERM"), Some(std::ffi::OsStr::new("truecolor")));
            for key in [
                "NO_COLOR", "CI", "CODEX_CI", "AI_AGENT", "CODEX_SESSION_ID", "CODEX_THREAD_ID",
                "ANTIGRAVITY_AGENT", "FORCE_COLOR", "CLAUDE_CODE_CHILD_SESSION",
                "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_ENTRYPOINT",
                "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_MESSAGING_SOCKET",
                "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_PID", "CLAUDE_AGENT_SDK_VERSION",
            ] {
                assert!(cmd.get_env(key).is_none(), "{key} was inherited");
            }
            for key in ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_AUTO_MODE_MODEL"] {
                assert_eq!(cmd.get_env(key), Some(std::ffi::OsStr::new("custom")));
            }
            // Explicit backend env is applied after sanitization.
            cmd.env("NO_COLOR", "1");
            assert_eq!(cmd.get_env("NO_COLOR"), Some(std::ffi::OsStr::new("1")));
        }
        let mut cmd = CommandBuilder::new("fixture");
        cmd.env("TERM", "vt100");
        cmd.env("COLORTERM", "24bit");
        cmd.env("FORCE_COLOR", "3");
        sanitize_terminal_env(&mut cmd);
        assert_eq!(cmd.get_env("TERM"), Some(std::ffi::OsStr::new("vt100")));
        assert_eq!(cmd.get_env("COLORTERM"), Some(std::ffi::OsStr::new("24bit")));
        assert_eq!(cmd.get_env("FORCE_COLOR"), Some(std::ffi::OsStr::new("3")));
    }

    #[test]
    fn resolve_codex_from_fallback_when_path_misses() {
        let saved_path = std::env::var_os("PATH");
        let saved_codex = std::env::var_os("CODEX_CLI_PATH");
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("kode-codex-path-test-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("codex");
        std::fs::write(&fake, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&fake).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&fake, perms).unwrap();
        }
        unsafe {
            std::env::set_var("PATH", "");
            std::env::set_var("CODEX_CLI_PATH", &fake);
        }
        let resolved = resolve_spawn_command("codex");
        assert_eq!(resolved, fake.display().to_string());

        unsafe {
            match saved_path {
                Some(v) => std::env::set_var("PATH", v),
                None => std::env::remove_var("PATH"),
            }
            match saved_codex {
                Some(v) => std::env::set_var("CODEX_CLI_PATH", v),
                None => std::env::remove_var("CODEX_CLI_PATH"),
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 回归:`cursor-agent` 官方安装脚本默认落地 `~/.local/bin/cursor-agent`。
    /// GUI 以 `.app` 方式启动时 PATH 可能不含这个目录,spawn 必须走通用
    /// `local_bin_fallback` 而不是原样把命令名丢给 CommandBuilder(那样会直接
    /// ENOENT)。用临时 `$HOME` 验证,覆盖 cursor-agent 之外的其它预置 backend
    /// (kimi / opencode / grok / kiro-cli 等)同款风险。
    #[test]
    fn resolve_command_falls_back_to_local_bin_when_path_misses() {
        let saved_path = std::env::var_os("PATH");
        let saved_home = std::env::var_os("HOME");
        #[cfg(windows)]
        let saved_profile = std::env::var_os("USERPROFILE");
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let home_dir = std::env::temp_dir().join(format!("kode-local-bin-home-test-{stamp}"));
        let local_bin = home_dir.join(".local").join("bin");
        std::fs::create_dir_all(&local_bin).unwrap();
        #[cfg(windows)]
        let fake = local_bin.join("cursor-agent.exe");
        #[cfg(not(windows))]
        let fake = local_bin.join("cursor-agent");
        std::fs::write(&fake, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&fake).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&fake, perms).unwrap();
        }
        unsafe {
            std::env::set_var("PATH", "");
            std::env::set_var("HOME", &home_dir);
            #[cfg(windows)]
            std::env::set_var("USERPROFILE", &home_dir);
        }
        let resolved = resolve_spawn_command("cursor-agent");
        assert_eq!(resolved, fake.display().to_string());

        unsafe {
            match saved_path {
                Some(v) => std::env::set_var("PATH", v),
                None => std::env::remove_var("PATH"),
            }
            match saved_home {
                Some(v) => std::env::set_var("HOME", v),
                None => std::env::remove_var("HOME"),
            }
            #[cfg(windows)]
            match saved_profile {
                Some(v) => std::env::set_var("USERPROFILE", v),
                None => std::env::remove_var("USERPROFILE"),
            }
        }
        let _ = std::fs::remove_dir_all(&home_dir);
    }

    #[cfg(not(windows))]
    #[tokio::test(flavor = "multi_thread")]
    async fn spawn_reads_echo_output() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<CoreEvent>();
        let host = PtyHost::spawn(
            42,
            shell_command(),
            &shell_args(if cfg!(windows) {
                "Write-Output HELLO_FROM_PTY"
            } else {
                "echo HELLO_FROM_PTY; sleep 0.2"
            }),
            portable_pty::PtySize {
                cols: 80,
                rows: 24,
                pixel_width: 0,
                pixel_height: 0,
            },
            std::env::temp_dir().as_path(),
            tx,
            &[],
        )
        .expect("spawn");

        let mut got = Vec::<u8>::new();
        let mut saw_output = false;
        let mut saw_exit = false;
        let _ = timeout(Duration::from_secs(2), async {
            while let Some(act) = rx.recv().await {
                match act {
                    CoreEvent::PtyBytes { bytes, .. } => {
                        got.extend(bytes);
                        if String::from_utf8_lossy(&got).contains("HELLO_FROM_PTY") {
                            saw_output = true;
                        }
                    }
                    CoreEvent::PtyExited { .. } => saw_exit = true,
                    _ => {}
                }
                if saw_output && saw_exit {
                    break;
                }
            }
        })
        .await;
        assert!(saw_output, "got: {:?}", String::from_utf8_lossy(&got));
        assert!(saw_exit, "PTY did not report exit before timeout");
        assert!(!host.is_alive());
        drop(host);

        let s = String::from_utf8_lossy(&got);
        assert!(s.contains("HELLO_FROM_PTY"), "got: {:?}", s);
    }

    #[cfg(not(windows))]
    #[tokio::test(flavor = "multi_thread")]
    async fn exit_code_propagates() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<CoreEvent>();
        let host = PtyHost::spawn(
            7,
            shell_command(),
            &shell_args(if cfg!(windows) { "exit 13" } else { "exit 13" }),
            portable_pty::PtySize {
                cols: 80,
                rows: 24,
                pixel_width: 0,
                pixel_height: 0,
            },
            std::env::temp_dir().as_path(),
            tx,
            &[],
        )
        .expect("spawn");

        let mut code = None;
        let _ = timeout(Duration::from_secs(2), async {
            while let Some(act) = rx.recv().await {
                if let CoreEvent::PtyExited { code: c, .. } = act {
                    code = c;
                    break;
                }
            }
        })
        .await;
        drop(host);

        assert_eq!(code, Some(13), "got: {:?}", code);
    }

    /// 回归:双击 .app 启动时 launchd 不传 TERM/COLORTERM,导致子 CLI(codebuddy/claude)
    /// 误判终端不支持颜色 → 视觉上"右边没颜色"。spawn 必须兜底设这两个环境变量。
    ///
    /// 用 SAFETY:`std::env::remove_var` 在 spawn 前临时移除父进程的终端能力和
    /// 主题提示,模拟 launchd 启动场景;spawn 后立即恢复,避免影响其他测试。
    /// 依赖 `--test-threads=1`(CODEBUDDY.md 已固定)。
    #[cfg(not(windows))]
    #[tokio::test(flavor = "multi_thread")]
    async fn spawn_sets_term_when_parent_env_missing() {
        let saved_term = std::env::var_os("TERM");
        let saved_colorterm = std::env::var_os("COLORTERM");
        let saved_term_theme = std::env::var_os("TERM_THEME");
        let saved_colorfgbg = std::env::var_os("COLORFGBG");
        // SAFETY: 测试单线程跑(--test-threads=1),且 spawn 前同步完成 env 修改。
        unsafe {
            std::env::remove_var("TERM");
            std::env::remove_var("COLORTERM");
            std::env::remove_var("TERM_THEME");
            std::env::remove_var("COLORFGBG");
        }

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<CoreEvent>();
        let host = PtyHost::spawn(
            99,
            shell_command(),
            &shell_args(if cfg!(windows) {
                "Write-Output \"TERM=$env:TERM CT=$env:COLORTERM TT=$env:TERM_THEME CFG=$env:COLORFGBG\""
            } else {
                "echo TERM=$TERM CT=$COLORTERM TT=$TERM_THEME CFG=$COLORFGBG; sleep 0.1"
            }),
            portable_pty::PtySize {
                cols: 80,
                rows: 24,
                pixel_width: 0,
                pixel_height: 0,
            },
            std::env::temp_dir().as_path(),
            tx,
            &[],
        )
        .expect("spawn");

        let mut got = Vec::<u8>::new();
        let _ = timeout(Duration::from_secs(2), async {
            while let Some(act) = rx.recv().await {
                if let CoreEvent::PtyBytes { bytes, .. } = act {
                    got.extend(bytes);
                    if String::from_utf8_lossy(&got).contains("CT=") {
                        break;
                    }
                }
            }
        })
        .await;
        drop(host);

        // 恢复 env(尽量不污染同进程后续测试)
        // SAFETY: 同上,单线程测试,spawn 已结束。
        unsafe {
            if let Some(v) = saved_term {
                std::env::set_var("TERM", v);
            }
            if let Some(v) = saved_colorterm {
                std::env::set_var("COLORTERM", v);
            }
            if let Some(v) = saved_term_theme {
                std::env::set_var("TERM_THEME", v);
            }
            if let Some(v) = saved_colorfgbg {
                std::env::set_var("COLORFGBG", v);
            }
        }

        let s = String::from_utf8_lossy(&got);
        assert!(
            s.contains("TERM=xterm-256color"),
            "child TERM not set, got: {:?}",
            s
        );
        assert!(
            s.contains("CT=truecolor"),
            "child COLORTERM not set, got: {:?}",
            s
        );
        assert!(
            s.contains("TT=dark"),
            "child TERM_THEME should default dark, got: {:?}",
            s
        );
        assert!(
            s.contains("CFG=15;0"),
            "child COLORFGBG should default dark, got: {:?}",
            s
        );
    }

    #[test]
    fn terminal_theme_env_dark_and_light() {
        let dark = terminal_theme_env(true);
        assert_eq!(
            dark,
            vec![
                ("TERM_THEME".into(), "dark".into()),
                ("COLORFGBG".into(), "15;0".into()),
            ]
        );
        let light = terminal_theme_env(false);
        assert_eq!(
            light,
            vec![
                ("TERM_THEME".into(), "light".into()),
                ("COLORFGBG".into(), "0;15".into()),
            ]
        );
        assert_eq!(parse_term_theme(Some("Dark")), Some(true));
        assert_eq!(parse_term_theme(Some(" light ")), Some(false));
        assert_eq!(parse_term_theme(Some("system")), None);
        assert_eq!(parse_term_theme(None), None);
    }

    #[test]
    fn terminal_theme_default_preserves_parent_hints() {
        let mut cmd = CommandBuilder::new("echo");
        cmd.env("TERM_THEME", "light");
        cmd.env("COLORFGBG", "0;15");

        apply_terminal_theme_env(&mut cmd, &[]);

        assert_eq!(
            cmd.get_env("TERM_THEME"),
            Some(std::ffi::OsStr::new("light"))
        );
        assert_eq!(cmd.get_env("COLORFGBG"), Some(std::ffi::OsStr::new("0;15")));
    }

    #[test]
    fn terminal_theme_defaults_to_dark_without_any_hint() {
        let mut cmd = CommandBuilder::new("echo");
        cmd.env_remove("TERM_THEME");
        cmd.env_remove("COLORFGBG");

        apply_terminal_theme_env(&mut cmd, &[]);

        assert_eq!(
            cmd.get_env("TERM_THEME"),
            Some(std::ffi::OsStr::new("dark"))
        );
        assert_eq!(cmd.get_env("COLORFGBG"), Some(std::ffi::OsStr::new("15;0")));
    }

    #[cfg(not(windows))]
    #[tokio::test(flavor = "multi_thread")]
    async fn extra_env_overrides_default_terminal_theme() {
        let extra = terminal_theme_env(false);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<CoreEvent>();
        let host = PtyHost::spawn(
            98,
            shell_command(),
            &shell_args(if cfg!(windows) {
                "Write-Output \"TT=$env:TERM_THEME CFG=$env:COLORFGBG\""
            } else {
                "echo TT=$TERM_THEME CFG=$COLORFGBG; sleep 0.1"
            }),
            portable_pty::PtySize {
                cols: 80,
                rows: 24,
                pixel_width: 0,
                pixel_height: 0,
            },
            std::env::temp_dir().as_path(),
            tx,
            &extra,
        )
        .expect("spawn");

        let mut got = Vec::<u8>::new();
        let _ = timeout(Duration::from_secs(2), async {
            while let Some(act) = rx.recv().await {
                if let CoreEvent::PtyBytes { bytes, .. } = act {
                    got.extend(bytes);
                    if String::from_utf8_lossy(&got).contains("CFG=") {
                        break;
                    }
                }
            }
        })
        .await;
        drop(host);

        let s = String::from_utf8_lossy(&got);
        assert!(s.contains("TT=light"), "extra_env should win, got: {:?}", s);
        assert!(s.contains("CFG=0;15"), "extra_env should win, got: {:?}", s);
    }

    /// 回归:从终端启动 kode 时父进程 PWD 是启动目录;子进程的 PWD 必须是 tab cwd
    /// (opencode 按 $PWD 记录会话目录)。用 env 而非 bash,bash 会自己校正 PWD。
    #[tokio::test(flavor = "multi_thread")]
    #[cfg(not(windows))]
    async fn child_pwd_matches_spawn_cwd() {
        let cwd = std::env::temp_dir().join(format!("kode-pwd-{}", std::process::id()));
        std::fs::create_dir_all(&cwd).unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<CoreEvent>();
        let host = PtyHost::spawn(
            97,
            "/usr/bin/env",
            &[],
            portable_pty::PtySize {
                cols: 200,
                rows: 24,
                pixel_width: 0,
                pixel_height: 0,
            },
            &cwd,
            tx,
            &[],
        )
        .expect("spawn");

        let mut got = Vec::<u8>::new();
        let _ = timeout(Duration::from_secs(2), async {
            while let Some(act) = rx.recv().await {
                match act {
                    CoreEvent::PtyBytes { bytes, .. } => got.extend(bytes),
                    CoreEvent::PtyExited { .. } => break,
                    _ => {}
                }
            }
        })
        .await;
        drop(host);
        let _ = std::fs::remove_dir_all(&cwd);

        let s = String::from_utf8_lossy(&got);
        let expected = format!("PWD={}", cwd.display());
        assert!(
            s.lines().any(|line| line.trim_end() == expected),
            "child PWD should be the spawn cwd, got: {s:?}"
        );
    }

    #[cfg(not(windows))]
    #[tokio::test(flavor = "multi_thread")]
    async fn write_then_read() {
        // bash 读一行 echo 回去
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<CoreEvent>();
        let host = PtyHost::spawn(
            1,
            shell_command(),
            &shell_args(if cfg!(windows) {
                "$line = Read-Host; Write-Output \"GOT:$line\""
            } else {
                "read line; echo GOT:$line; sleep 0.1"
            }),
            portable_pty::PtySize {
                cols: 80,
                rows: 24,
                pixel_width: 0,
                pixel_height: 0,
            },
            std::env::temp_dir().as_path(),
            tx,
            &[],
        )
        .expect("spawn");

        // 等 bash 起来再写
        tokio::time::sleep(Duration::from_millis(150)).await;
        host.write_all(b"WORLD\n").expect("write");

        let mut got = Vec::<u8>::new();
        let _ = timeout(Duration::from_secs(2), async {
            while let Some(act) = rx.recv().await {
                if let CoreEvent::PtyBytes { bytes, .. } = act {
                    got.extend(bytes);
                    if String::from_utf8_lossy(&got).contains("GOT:WORLD") {
                        break;
                    }
                }
            }
        })
        .await;
        drop(host);

        let s = String::from_utf8_lossy(&got);
        assert!(s.contains("GOT:WORLD"), "got: {:?}", s);
    }
}

#[cfg(all(test, unix))]
#[test]
fn grok_discovery_avoids_the_npm_1_x_shim() {
    use std::os::unix::fs::PermissionsExt;

    let fixture = std::env::temp_dir().join(format!("kode-grok-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&fixture).unwrap();
    let home = fixture.as_path();
    let shim = home.join("grok");
    std::fs::write(&shim, "#!/bin/sh\necho grok 1.0.13\n").unwrap();
    std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(find_grok(Some(home), None, Some(home.as_os_str())), None);

    let bin = home.join(".grok/bin");
    std::fs::create_dir_all(&bin).unwrap();
    let unified = bin.join("grok");
    std::fs::write(&unified, "#!/bin/sh\necho grok 2.0.25\n").unwrap();
    std::fs::set_permissions(&unified, std::fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(
        find_grok(Some(home), None, Some(home.as_os_str())),
        Some(unified)
    );
    std::fs::remove_dir_all(fixture).unwrap();
}

#[test]
fn grok_windows_install_copies_are_scoped_to_the_configured_bin() {
    let root = std::env::temp_dir().join(format!("kode-grok-win-{}", uuid::Uuid::new_v4()));
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    for name in ["agent.exe", "grok.exe", "gork.exe", "agent-host.exe"] {
        let path = bin.canonicalize().unwrap().join(name);
        assert!(is_grok_install(&path, Some(&root), None));
    }
    let alias = bin.join("agent.exe");
    std::fs::write(&alias, "").unwrap();
    assert!(is_grok_command_in(&alias, None, Some(&root), None));
    assert!(!is_grok_command_in(&alias, None, Some(&root.join("other")), None));
    assert!(!is_grok_command_in(&bin.join("cursor-agent.exe"), None, Some(&root), None));
    std::fs::remove_dir_all(root).unwrap();
}
