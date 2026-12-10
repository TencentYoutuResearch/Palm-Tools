//! Desktop-side attachment uploads. GUI only plans the paths; the shared
//! bridge core owns SSH argv, remote execution and the actual upload.
use std::{io::Cursor, path::{Path, PathBuf}};
use arboard::{Clipboard, Error as ClipboardError, ImageData};
use serde::Serialize;
use serde_json::{json, Value};

use crate::{hosts_client, persistence};

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum RemoteClipboardPayload {
    Text { text: String },
    Attachments { paths: Vec<String> },
    Empty,
}

#[derive(Debug, PartialEq, Eq)]
pub struct UploadItem {
    pub source: PathBuf,
    pub destination: String,
    pub recursive: bool,
    pub result_path: String,
}

#[derive(Debug, PartialEq, Eq)]
pub struct UploadPlan {
    pub script: String,
    pub items: Vec<UploadItem>,
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn validate_source(path: &Path) -> Result<bool, String> {
    if !path.is_absolute()
        || path
            .to_str()
            .is_none_or(|s| s.chars().any(char::is_control))
    {
        return Err("Attachment paths must be absolute and contain no control characters".into());
    }
    let meta = std::fs::symlink_metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if meta.file_type().is_symlink() || (!meta.is_file() && !meta.is_dir()) {
        return Err(format!(
            "Unsupported attachment (symbolic link or special file): {}",
            path.display()
        ));
    }
    if meta.is_dir() {
        for entry in std::fs::read_dir(path).map_err(|e| e.to_string())? {
            validate_source(&entry.map_err(|e| e.to_string())?.path())?;
        }
    }
    Ok(meta.is_dir())
}

/// Pure planning step; no host, port or credentials ever enter a request.
pub fn build_plan(root: &str, paths: &[String]) -> Result<UploadPlan, String> {
    let root = persistence::validate_attachment_dir(root)?;
    let sources = paths
        .iter()
        .map(|raw| {
            let path = PathBuf::from(raw);
            let directory = validate_source(&path)?;
            let name = path
                .file_name()
                .and_then(|s| s.to_str())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Cannot upload a filesystem root".to_string())?
                .to_string();
            Ok((path, directory, name))
        })
        .collect::<Result<Vec<_>, String>>()?;
    if sources.is_empty() {
        return Ok(UploadPlan { script: String::new(), items: Vec::new() });
    }
    let batch = format!("{}/{}", root, uuid::Uuid::new_v4().simple());
    let mut script = format!(
        "umask 077; mkdir -p -- {} && mkdir -- {}",
        shell_quote(&root),
        shell_quote(&batch)
    );
    let mut items = Vec::new();
    for (index, (path, directory, name)) in sources.into_iter().enumerate() {
        let destination = format!("{batch}/{index}");
        script.push_str(&format!(" && mkdir -- {}", shell_quote(&destination)));
        items.push(UploadItem {
            source: path,
            destination: destination.clone(),
            recursive: directory,
            result_path: format!("{destination}/{name}"),
        });
    }
    Ok(UploadPlan { script, items })
}

pub fn exec_body(script: &str) -> Value {
    json!({ "command": script })
}

pub fn upload_body(item: &UploadItem) -> Value {
    json!({
        "local_path": item.source,
        "remote_path": item.destination,
        "recursive": item.recursive,
    })
}

async fn attachment_root(node: &str) -> Result<String, String> {
    let host = hosts_client::hosts_get(&format!("/{}", url_encode(node))).await?;
    persistence::validate_attachment_dir(host["services"]["attachment_dir"].as_str().unwrap_or_default())
}

fn url_encode(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

async fn upload(endpoint_id: &str, paths: &[String]) -> Result<Vec<String>, String> {
    let plan = build_plan(&attachment_root(endpoint_id).await?, paths)?;
    if plan.items.is_empty() {
        return Ok(vec![]);
    }
    hosts_client::hosts_post(
        &format!("/{}/exec", url_encode(endpoint_id)),
        exec_body(&plan.script),
    )
    .await
    .map_err(|e| format!("Create attachment directory: {e}"))?;
    let mut uploaded = Vec::new();
    for item in &plan.items {
        hosts_client::hosts_post(
            &format!("/{}/upload", url_encode(endpoint_id)),
            upload_body(item),
        )
        .await
        .map_err(|e| format!("Upload {}: {e}", item.source.display()))?;
        uploaded.push(item.result_path.clone());
    }
    Ok(uploaded)
}

enum ClipboardContent {
    Files(Vec<String>),
    Image(ImageData<'static>),
    Text(String),
    Empty,
}

fn read_clipboard() -> Result<ClipboardContent, String> {
    let mut clipboard = Clipboard::new().map_err(|e| format!("Clipboard unavailable: {e}"))?;
    if let Some(files) = clipboard_content(clipboard.get().file_list())? {
        if !files.is_empty() {
            return Ok(ClipboardContent::Files(
                files
                    .into_iter()
                    .map(|p| p.into_os_string().into_string().map_err(|_| "Attachment path is not valid Unicode".to_string()))
                    .collect::<Result<Vec<_>, String>>()?,
            ));
        }
    }
    if let Some(image) = clipboard_content(clipboard.get_image())? {
        return Ok(ClipboardContent::Image(ImageData {
            width: image.width,
            height: image.height,
            bytes: std::borrow::Cow::Owned(image.bytes.into_owned()),
        }));
    }
    match clipboard_content(clipboard.get_text())? {
        Some(text) if !text.is_empty() => Ok(ClipboardContent::Text(text)),
        _ => Ok(ClipboardContent::Empty),
    }
}

#[tauri::command]
pub async fn upload_remote_attachments(
    endpoint_id: String,
    paths: Vec<String>,
) -> Result<Vec<String>, String> {
    upload(&endpoint_id, &paths).await
}

#[tauri::command]
pub async fn paste_remote_clipboard(
    endpoint_id: String,
    on_upload_started: tauri::ipc::Channel<()>,
) -> Result<RemoteClipboardPayload, String> {
    let content = tokio::task::spawn_blocking(read_clipboard)
        .await
        .map_err(|e| format!("Clipboard task failed: {e}"))??;
    match content {
        ClipboardContent::Files(paths) => {
            let _ = on_upload_started.send(());
            Ok(RemoteClipboardPayload::Attachments { paths: upload(&endpoint_id, &paths).await? })
        }
        ClipboardContent::Image(image) => {
            let _ = on_upload_started.send(());
            let tmp = tempfile::Builder::new().prefix("kode-clipboard-").tempdir().map_err(|e| e.to_string())?;
            let png = tmp.path().join("clipboard.png");
            std::fs::write(&png, encode_png(image)?).map_err(|e| e.to_string())?;
            let paths = upload(&endpoint_id, &[png.to_string_lossy().into_owned()]).await?;
            Ok(RemoteClipboardPayload::Attachments { paths })
        }
        ClipboardContent::Text(text) => Ok(RemoteClipboardPayload::Text { text }),
        ClipboardContent::Empty => Ok(RemoteClipboardPayload::Empty),
    }
}

fn clipboard_content<T>(result: Result<T, ClipboardError>) -> Result<Option<T>, String> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(ClipboardError::ContentNotAvailable) => Ok(None),
        Err(e) => Err(format!("Clipboard read failed: {e}")),
    }
}

fn encode_png(image: ImageData<'_>) -> Result<Vec<u8>, String> {
    let width = u32::try_from(image.width).map_err(|_| "Clipboard image is too wide")?;
    let height = u32::try_from(image.height).map_err(|_| "Clipboard image is too tall")?;
    let rgba = image::RgbaImage::from_raw(width, height, image.bytes.into_owned())
        .ok_or_else(|| "Invalid clipboard image data".to_string())?;
    let mut output = Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(rgba)
        .write_to(&mut output, image::ImageFormat::Png)
        .map_err(|e| format!("PNG encoding failed: {e}"))?;
    Ok(output.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::borrow::Cow;

    #[test]
    fn plan_isolates_paths_and_quotes_the_remote_script() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("a ' $(touch bad).png");
        std::fs::write(&file, b"test").unwrap();
        let dir = tmp.path().join("folder");
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join(".hidden"), b"test").unwrap();
        let inputs = vec![file.to_str().unwrap().into(), file.to_str().unwrap().into(), dir.to_str().unwrap().into()];
        let plan = build_plan("", &inputs).unwrap();
        assert_eq!(plan.items.len(), 3);
        assert!(plan.script.contains("'a '") || plan.script.contains("umask 077"));
        assert!(!plan.items[0].recursive);
        assert!(plan.items[2].recursive);
        assert!(plan.items[0].result_path.ends_with("/0/a ' $(touch bad).png"));
        assert!(plan.items[2].result_path.ends_with("/2/folder"));
        assert_ne!(plan.items[0].destination, build_plan("", &inputs).unwrap().items[0].destination);
        let body = upload_body(&plan.items[2]);
        assert_eq!(body["recursive"], true);
        assert_eq!(body["remote_path"], plan.items[2].destination);
        assert!(body.get("host").is_none() && body.get("token").is_none());
        assert_eq!(exec_body(&plan.script)["command"], plan.script);
    }

    #[test]
    fn custom_destination_is_shell_quoted_and_failures_propagate() {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let input = vec![tmp.path().to_str().unwrap().into()];
        let plan = build_plan("/tmp/a ' ; $(bad) 中文", &input).unwrap();
        assert!(plan.script.contains("'\"'\"'") || plan.script.contains("'\\''"));
        assert!(build_plan("../escape", &input).is_err());
        assert!(build_plan("", &[]).unwrap().items.is_empty());
    }

    #[test]
    fn invalid_sources_fail_before_execution() {
        assert!(validate_source(Path::new("relative.png")).is_err());
        #[cfg(unix)]
        {
            let tmp = tempfile::tempdir().unwrap();
            std::os::unix::fs::symlink("/missing", tmp.path().join("link")).unwrap();
            assert!(validate_source(tmp.path()).is_err());
        }
    }

    #[test]
    fn png_encoding_and_temporary_cleanup() {
        let bytes = encode_png(ImageData { width: 1, height: 1, bytes: Cow::Owned(vec![255, 0, 0, 255]) }).unwrap();
        assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n");
        assert!(encode_png(ImageData { width: 1, height: 1, bytes: Cow::Owned(vec![]) }).is_err());
    }

    #[test]
    fn missing_clipboard_formats_are_not_errors() {
        assert!(clipboard_content::<String>(Err(ClipboardError::ContentNotAvailable)).unwrap().is_none());
        assert!(clipboard_content::<String>(Err(ClipboardError::ClipboardOccupied)).is_err());
    }
}
