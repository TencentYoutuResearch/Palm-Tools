//! Absolute artifact references are a file-only exception, never search,
//! directory listing or archive roots.
use std::path::{Path, PathBuf};

pub(crate) fn sensitive(path: &Path) -> bool {
    path.iter().any(|part| {
        let name = part.to_string_lossy().to_ascii_lowercase();
        matches!(
            name.as_str(),
            ".ssh" | ".gnupg" | ".aws" | ".azure" | ".kube" | ".netrc" | ".npmrc" | ".env"
        ) || name.starts_with(".env.")
    })
}

pub(super) struct ArtifactRoots {
    home: Option<PathBuf>,
    temp: Vec<(PathBuf, PathBuf)>,
    worktree: Option<PathBuf>,
}

impl ArtifactRoots {
    pub(super) fn new() -> Self {
        let temp = [
            std::env::temp_dir(),
            #[cfg(unix)]
            PathBuf::from("/tmp"),
        ];
        Self {
            home: dirs::home_dir().and_then(|dir| dir.canonicalize().ok()),
            worktree: None,
            temp: temp
                .into_iter()
                .filter_map(|dir| Some((dir.clone(), dir.canonicalize().ok()?)))
                .collect(),
        }
    }

    pub(super) fn is_broad_root(&self, path: &Path) -> bool {
        path.parent().is_none()
            || self
                .home
                .as_ref()
                .is_some_and(|home| home.starts_with(path))
            || self.temp.iter().any(|(_, dir)| dir.starts_with(path))
    }

    pub(super) fn set_worktree(&mut self, configured: &Path) {
        self.worktree = configured.canonicalize().ok().filter(|dir| {
            !self.is_broad_root(dir) && kode_core::pty::simplify_windows_path(dir) == configured
        });
    }

    pub(super) fn permits(&self, input: &Path, real: &Path) -> bool {
        let extension = real
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let html = matches!(extension.as_str(), "html" | "htm");
        let artifact = html
            || kode_relay_protocol::media::mime(real).is_some()
            || matches!(
                extension.as_str(),
                "md" | "markdown" | "pdf" | "svg" | "docx" | "xlsx" | "pptx" | "csv" | "zip"
            );
        if !artifact || input.file_name() != real.file_name() || !real.is_file() {
            return false;
        }
        // Do not canonicalize a fixed subdirectory into a new grant. The
        // real home may itself be a symlink, but its artifact roots may not.
        if let Some(home) = &self.home {
            if [
                ".gemini/antigravity-cli/brain",
                ".gemini/antigravity/brain",
                ".codex/generated_images",
                ".claude/artifacts",
                ".kode/artifacts",
                ".dsh/artifacts",
            ]
            .iter()
            .any(|dir| real.starts_with(home.join(dir)))
                || (html
                    && ([
                        ".gemini",
                        ".claude",
                        ".codex",
                        ".kode",
                        ".dsh",
                        ".local/share/kode/worktrees",
                    ]
                    .iter()
                    .any(|dir| real.starts_with(home.join(dir)))
                        || self
                            .worktree
                            .as_ref()
                            .is_some_and(|dir| real.starts_with(dir))))
            {
                return true;
            }
        }
        // /tmp is shared on Linux. Neither another user's files nor symlinks
        // into a different directory are trusted temporary outputs.
        self.temp.iter().any(|(original, dir)| {
            dir.parent().is_some()
                && !self.home.as_ref().is_some_and(|home| home.starts_with(dir))
                && real
                    .strip_prefix(dir)
                    .is_ok_and(|suffix| input == real || input == original.join(suffix))
                && input.symlink_metadata().is_ok_and(|meta| {
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::MetadataExt;
                        if meta.uid() != unsafe { libc::geteuid() } || meta.nlink() != 1 {
                            return false;
                        }
                    }
                    meta.is_file()
                })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::file_preview::{chunk, inspect_path, SessionRoots};
    use std::fs;

    #[tokio::test]
    async fn external_outputs_are_absolute_file_only_and_never_credential_directories() {
        let tmp = tempfile::tempdir().unwrap();
        let cwd = tmp.path().join("workspace");
        // Windows canonicalize() yields verbatim `\\?\` paths. ArtifactRoots
        // keeps that canonical home (as production does), while clients only
        // ever see and send back the simplified display form.
        let home = tmp.path().canonicalize().unwrap().join("home");
        let display_home = kode_core::pty::simplify_windows_path(&home);
        let brain = display_home.join(".gemini/antigravity-cli/brain/thread");
        fs::create_dir(&cwd).unwrap();
        fs::create_dir_all(&brain).unwrap();
        let mut roots = SessionRoots::new(cwd.clone());
        roots.artifacts = ArtifactRoots {
            home: Some(home.clone()),
            temp: vec![],
            worktree: None,
        };
        let html = brain.join("report.html");
        fs::write(&html, "hello").unwrap();
        let raw = html.to_str().unwrap();
        for download in [true, false] {
            assert_eq!(chunk(&roots, raw, 0, false, download, Default::default()).unwrap()["size"], 5);
        }
        assert!(roots.resolve("report.html").is_err());
        assert_eq!(roots.resolve(brain.to_str().unwrap()).unwrap_err().0, 403);
        let auth = display_home.join(".gemini/oauth_creds.json");
        fs::write(&auth, "private").unwrap();
        assert_eq!(roots.resolve(auth.to_str().unwrap()).unwrap_err().0, 403);
        // A `\\?\` prefix is a UNC-style input and is rejected up front, so a
        // client cannot smuggle a verbatim path past the guard.
        if home != display_home {
            assert_eq!(
                roots
                    .resolve(
                        home.join(".gemini/antigravity-cli/brain/thread/report.html")
                            .to_str()
                            .unwrap()
                    )
                    .unwrap_err()
                    .0,
                403
            );
        }
        #[cfg(unix)]
        {
            let outside = home.join("elsewhere");
            fs::create_dir(&outside).unwrap();
            fs::write(outside.join("report.html"), "outside").unwrap();
            std::os::unix::fs::symlink(&outside, brain.join("link")).unwrap();
            assert_eq!(
                roots
                    .resolve(brain.join("link/report.html").to_str().unwrap())
                    .unwrap_err()
                    .0,
                403
            );
        }
        assert_eq!(inspect_path(roots, raw.into(), false, false).await.1["size"], 5);
        let roots = SessionRoots::new(cwd.clone());
        let photo = tmp.path().join("result.png");
        fs::write(&photo, "image").unwrap();
        assert_eq!(
            chunk(&roots, photo.to_str().unwrap(), 0, true, false, Default::default()).unwrap()["mime"],
            "image/png"
        );
        assert_eq!(roots.resolve("../result.png").unwrap_err().0, 403);
        assert_eq!(
            roots.resolve(tmp.path().to_str().unwrap()).unwrap_err().0,
            403
        );
        for name in [".ssh", ".GnuPG", ".aws", ".azure", ".kube"] {
            fs::create_dir(cwd.join(name)).unwrap();
            fs::write(cwd.join(name).join("private.html"), "private").unwrap();
            assert_eq!(
                roots
                    .resolve(&format!("{name}/private.html"))
                    .unwrap_err()
                    .0,
                403
            );
        }
        assert_eq!(
            inspect_path(roots, ".".into(), true, false).await.1["entries"],
            serde_json::json!([])
        );
    }
}
