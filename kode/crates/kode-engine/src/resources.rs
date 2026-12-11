//! Locate the bundled static kode package. Resource discovery only — all SSH
//! argv and deployment orchestration live in `kode_bridge::remote_hosts`.
const TARBALL_RESOURCE: &str = "resources/kode-remote-memory-bridge-linux-musl.tar.gz";

pub fn resolve_local_tarball() -> Result<String, String> {
    if let Some(root) = std::env::var_os("KODE_ENGINE_RESOURCES") {
        let path = std::path::PathBuf::from(root).join(TARBALL_RESOURCE);
        if path.metadata().map(|m| m.len() > 0).unwrap_or(false) {
            return Ok(path.to_string_lossy().into_owned());
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            let bundle_resource = exe_dir
                .parent()
                .map(|p| p.join("Resources").join(TARBALL_RESOURCE))
                .unwrap_or_default();
            for p in [exe_dir.join(TARBALL_RESOURCE), bundle_resource] {
                if p.metadata().map(|m| m.len() > 0).unwrap_or(false) {
                    return Ok(p.to_string_lossy().into_owned());
                }
            }
        }
    }
    let candidates = [
        "target/remote-memory-bridge/kode-remote-memory-bridge-x86_64-unknown-linux-musl.tar.gz",
        "../target/remote-memory-bridge/kode-remote-memory-bridge-x86_64-unknown-linux-musl.tar.gz",
    ];
    for c in candidates {
        let expanded = expand_home(c);
        if std::path::Path::new(&expanded).exists() {
            return Ok(expanded);
        }
    }
    Err(
        "tarball not found. Run `bash deploy/build-remote-memory-bridge.sh --musl` first, or build the GUI with `tauri build` to bundle it as a resource."
            .into(),
    )
}

fn expand_home(p: &str) -> String {
    if let Some(rest) = p.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest).to_string_lossy().into_owned();
        }
    }
    p.to_string()
}
