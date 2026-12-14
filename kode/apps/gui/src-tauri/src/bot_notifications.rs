#[tauri::command]
pub fn bot_notification(
    app: tauri::AppHandle,
    title: String,
    body: String,
    avatar: Option<String>,
    session_id: Option<u64>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let handle = app.clone();
        app.run_on_main_thread(move || {
            macos::show(&handle, &title, &body, avatar.as_deref(), session_id)
        })
        .map_err(|error| error.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, title, body, avatar, session_id);
    Ok(())
}

#[cfg(target_os = "macos")]
mod macos {
    use base64::Engine as _;
    use block2::RcBlock;
    use objc2::{rc::Retained, runtime::Bool};
    use objc2_foundation::{NSArray, NSBundle, NSError, NSString, NSURL};
    use objc2_user_notifications::*;
    use tauri::Manager;

    fn center() -> Option<Retained<UNUserNotificationCenter>> {
        let bundle = NSBundle::mainBundle();
        if bundle.bundleIdentifier().is_none() || !bundle.bundlePath().to_string().ends_with(".app")
        {
            return None;
        }
        Some(UNUserNotificationCenter::currentNotificationCenter())
    }

    pub fn show(
        app: &tauri::AppHandle,
        title: &str,
        body: &str,
        avatar: Option<&str>,
        session_id: Option<u64>,
    ) {
        if app
            .get_webview_window("main")
            .is_some_and(|window| window.is_focused().unwrap_or(false))
        {
            return;
        }
        let Some(center) = center() else { return };
        let title: String = title.chars().take(120).collect();
        let body: String = body.chars().take(220).collect();
        let avatar = avatar
            .filter(|avatar| avatar.len() < 2_000_000)
            .map(str::to_owned);
        let app = app.clone();
        let authorized = RcBlock::new(move |granted: Bool, _error: *mut NSError| {
            let avatar = avatar.clone();
            let title = title.clone();
            let body = body.clone();
            let _ = app.run_on_main_thread(move || {
                if granted.as_bool() {
                    deliver(&title, &body, avatar.as_deref(), session_id);
                }
            });
        });
        // The OS persists the authorization decision. Subsequent requests
        // return that decision without presenting the permission sheet again.
        center.requestAuthorizationWithOptions_completionHandler(
            UNAuthorizationOptions::Alert,
            &authorized,
        );
    }

    fn deliver(title: &str, body: &str, avatar: Option<&str>, session_id: Option<u64>) {
        let Some(center) = center() else { return };
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(title));
        content.setBody(&NSString::from_str(body));
        let file = avatar.and_then(attachment_file);
        let mut attached = false;
        if let Some(file) = &file {
            let url = NSURL::fileURLWithPath(&NSString::from_str(&file.path().to_string_lossy()));
            if let Ok(attachment) = unsafe {
                UNNotificationAttachment::attachmentWithIdentifier_URL_options_error(
                    &NSString::from_str("avatar"),
                    &url,
                    None,
                )
            } {
                content.setAttachments(&NSArray::from_retained_slice(&[attachment]));
                attached = true;
            }
        }
        let id = NSString::from_str(&format!(
            "kode.bot.{}.{}",
            uuid::Uuid::new_v4(),
            session_id.unwrap_or_default()
        ));
        let request =
            UNNotificationRequest::requestWithIdentifier_content_trigger(&id, &content, None);
        let (title, body) = (title.to_owned(), body.to_owned());
        let done = RcBlock::new(move |error: *mut NSError| {
            // The system imports the attachment before completing the request.
            let _keep_file_alive = &file;
            if error.is_null() {
                return;
            }
            if attached {
                deliver(&title, &body, None, session_id);
            } else {
                tracing::warn!("macOS rejected a bot notification");
            }
        });
        center.addNotificationRequest_withCompletionHandler(&request, Some(&done));
    }

    fn attachment_file(avatar: &str) -> Option<tempfile::NamedTempFile> {
        let bytes = if let Some((_, encoded)) = avatar
            .strip_prefix("data:image/")
            .and_then(|data| data.split_once(";base64,"))
        {
            base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .ok()?
        } else {
            use std::io::Read;
            let path = std::path::Path::new(avatar);
            if !path.is_absolute()
                || !matches!(
                    path.extension()?.to_str()?.to_ascii_lowercase().as_str(),
                    "png" | "jpg" | "jpeg" | "webp"
                )
                || !path.is_file()
            {
                return None;
            }
            let mut bytes = Vec::new();
            std::fs::File::open(path)
                .ok()?
                .take(2_000_001)
                .read_to_end(&mut bytes)
                .ok()?;
            bytes
        };
        if bytes.len() > 2_000_000 {
            return None;
        }
        let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
            .with_guessed_format()
            .ok()?;
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(4096);
        limits.max_image_height = Some(4096);
        reader.limits(limits);
        let image = reader.decode().ok()?.thumbnail(256, 256);
        let mut file = tempfile::Builder::new().suffix(".png").tempfile().ok()?;
        image
            .write_to(file.as_file_mut(), image::ImageFormat::Png)
            .ok()?;
        Some(file)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn attachment_is_a_resized_png_and_leaves_source_intact() {
            let dir = tempfile::tempdir().unwrap();
            let source = dir.path().join("avatar.jpg");
            image::RgbImage::new(512, 256).save(&source).unwrap();
            let attachment = attachment_file(source.to_str().unwrap()).unwrap();
            assert_eq!(
                image::open(attachment.path())
                    .unwrap()
                    .to_rgb8()
                    .dimensions(),
                (256, 128)
            );
            assert!(source.is_file());
        }

        #[test]
        fn missing_or_invalid_avatar_has_no_attachment() {
            assert!(attachment_file("gallery/missing").is_none());
            assert!(attachment_file("data:image/png;base64,invalid").is_none());
        }
    }
}
