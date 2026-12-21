use crate::extensions::bot_notifications::ClickRoute;
use pulldown_cmark::{html, Options, Parser};
use serde_json::Value;
use unicode_segmentation::UnicodeSegmentation;

#[derive(Clone)]
pub(crate) enum Route {
    Report(Option<u64>),
    Keyed(ClickRoute),
}

#[derive(Clone)]
pub(crate) struct Notice {
    pub id: String,
    pub group: Option<String>,
    pub title: String,
    pub subtitle: Option<String>,
    pub body: String,
    pub silent: bool,
    pub avatar: Option<String>,
    pub agent: Option<String>,
    pub severity: Option<String>,
    pub route: Route,
}

fn clip(text: &str, limit: usize) -> String {
    let mut graphemes = text.grapheme_indices(true);
    let Some((last, _)) = graphemes.nth(limit - 1) else {
        return text.into();
    };
    if graphemes.next().is_some() {
        format!("{}…", &text[..last])
    } else {
        text.into()
    }
}

fn strip_envelope(text: &str) -> &str {
    let text = text.trim_start();
    text.strip_prefix('【')
        .and_then(|rest| rest.split_once('】'))
        .filter(|(label, _)| !label.is_empty() && !label.contains(['\r', '\n']))
        .map_or(text, |(_, body)| body.trim_start())
}

fn markdown_plain(source: &str) -> String {
    let options = Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TABLES;
    let mut html = String::new();
    html::push_html(&mut html, Parser::new_ext(source, options));
    let document = dom_query::Document::fragment(html);
    document.select("script, style").remove();
    for node in document.select("img").nodes() {
        let alt = node.attr_or("alt", "");
        node.set_text(alt);
    }
    document.select("li").prepend_html(" • ");
    for node in document
        .select("br, p, pre, li, td, th, div, blockquote, h1, h2, h3, h4, h5, h6")
        .nodes()
    {
        node.after_html(" ");
    }
    document
        .text()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn nonempty(value: &Value) -> Option<String> {
    value.as_str().filter(|s| !s.is_empty()).map(str::to_owned)
}

impl Notice {
    pub(crate) fn from_feed(message: &Value) -> Option<Self> {
        if message["extension"] != "kode" || message["type"] != "notify" {
            return None;
        }
        let route: ClickRoute = serde_json::from_value(message.clone()).ok()?;
        if route.bot.is_empty() || route.notification_id.is_empty() {
            return None;
        }
        let id = nonempty(&message["id"]).unwrap_or_else(|| route.notification_id.clone());
        let group = nonempty(&message["threadIdentifier"])
            .or_else(|| nonempty(&message["group"]))
            .or_else(|| Some(format!("bot:{}", route.bot)));
        let body = match message["body_plain"].as_str() {
            Some(body) => body.into(),
            None => markdown_plain(strip_envelope(message["body"].as_str()?)),
        };
        Some(
            Self {
                id,
                group,
                body,
                title: nonempty(&message["title"])
                    .or_else(|| nonempty(&message["bot_name"]))
                    .unwrap_or_else(|| "Kode".into()),
                subtitle: nonempty(&message["subtitle"]),
                avatar: nonempty(&message["avatar"]),
                agent: nonempty(&message["bot_agent_type"]),
                severity: nonempty(&message["severity"]),
                silent: message["silent"].as_bool().unwrap_or(false),
                route: Route::Keyed(route),
            }
            .normalized(cfg!(target_os = "macos")),
        )
    }

    fn normalized(mut self, has_subtitle: bool) -> Self {
        let title = self
            .title
            .trim_end()
            .strip_suffix(" · Kode")
            .unwrap_or(&self.title);
        self.title = clip(title, 80);
        self.subtitle = self.subtitle.map(|subtitle| clip(&subtitle, 80));
        let mut body = strip_envelope(&self.body).to_owned();
        if !has_subtitle {
            if let Some(subtitle) = self.subtitle.take() {
                body = if body.is_empty() {
                    subtitle
                } else {
                    format!("{subtitle}\n{body}")
                };
            }
        }
        self.body = clip(&body, 220);
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn keyed_feed_consumes_plain_text_and_preserves_metadata() {
        let emoji = "👩🏽‍💻";
        let notice = Notice::from_feed(&json!({
            "extension":"kode", "type":"notify", "bot":"kit", "notification_id":"notice",
            "title":"Deploy: (Prod) · Kode", "subtitle":emoji.repeat(81), "body":"unused",
            "body_plain":format!("【Envelope】{}", emoji.repeat(221)), "group":"older",
            "threadIdentifier":"thread", "silent":true, "id":"stable",
            "avatar":"gallery/kit","bot_agent_type":"codex","severity":"warning",
        }))
        .unwrap();
        assert_eq!(notice.id, "stable");
        assert_eq!(notice.group.as_deref(), Some("thread"));
        assert_eq!(notice.title, "Deploy: (Prod)");
        if cfg!(target_os = "macos") {
            assert_eq!(notice.subtitle, Some(format!("{}…", emoji.repeat(79))));
            assert_eq!(notice.body, format!("{}…", emoji.repeat(219)));
        } else {
            assert_eq!(
                notice.body,
                format!("{}…\n{}…", emoji.repeat(79), emoji.repeat(138))
            );
        }
        assert!(notice.silent);
        assert_eq!(notice.avatar.as_deref(), Some("gallery/kit"));
        assert_eq!(notice.agent.as_deref(), Some("codex"));
        assert_eq!(notice.severity.as_deref(), Some("warning"));
    }

    #[test]
    fn markdown_is_flattened_before_clipping() {
        let text = "【Envelope】\n\n# Head\n\n> **bold** and ~~old~~\n\n- [anchor](https://example.com)\n- ![alt](example.png)\n\n```js\nconst   value = 1;\n```\n\nInline `code`.\n\n<script>discard</script>";
        assert_eq!(
            markdown_plain(strip_envelope(text)),
            "Head bold and old • anchor • alt const value = 1; Inline code."
        );
        assert_eq!(
            markdown_plain("<pre><code>line 1\nline 2</code></pre>"),
            "line 1 line 2"
        );
        let emoji = "👩🏽‍💻";
        assert_eq!(
            clip(&markdown_plain(&format!("**{}**", emoji.repeat(220))), 220),
            emoji.repeat(220)
        );
    }
}

#[tauri::command]
pub fn bot_notification(
    app: tauri::AppHandle,
    title: String,
    body: String,
    avatar: Option<String>,
    session_id: Option<u64>,
    subtitle: Option<String>,
    id: Option<String>,
    group: Option<String>,
    thread_identifier: Option<String>,
    silent: Option<bool>,
    bot_name: Option<String>,
    bot_agent_type: Option<String>,
    severity: Option<String>,
) -> Result<(), String> {
    let id = id.filter(|s| !s.is_empty()).unwrap_or_else(|| {
        format!(
            "{}:{}",
            group.clone().unwrap_or_else(|| {
                bot_name
                    .as_ref()
                    .map_or_else(|| "bot".into(), |name| format!("bot:{name}"))
            }),
            session_id.map_or_else(|| "main".into(), |session| session.to_string())
        )
    });
    show(
        &app,
        Notice {
            id: format!("report:{id}"),
            title,
            body,
            avatar,
            subtitle,
            group: thread_identifier.filter(|s| !s.is_empty()).or(group),
            silent: silent.unwrap_or(false),
            agent: bot_agent_type,
            severity,
            route: Route::Report(session_id),
        }
        .normalized(cfg!(target_os = "macos")),
    )
}

#[tauri::command]
pub fn close_bot_notification(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    id: Option<String>,
    group: Option<String>,
    thread_identifier: Option<String>,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("main webview required".into());
    }
    close(
        &app,
        id,
        thread_identifier.filter(|s| !s.is_empty()).or(group),
    )
}

pub(crate) fn show(app: &tauri::AppHandle, notice: Notice) -> Result<(), String> {
    #[cfg(any(target_os = "macos", windows))]
    {
        let handle = app.clone();
        app.run_on_main_thread(move || platform::show(&handle, notice))
            .map_err(|error| error.to_string())?;
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    let _ = (app, notice);
    Ok(())
}

pub(crate) fn close(
    app: &tauri::AppHandle,
    id: Option<String>,
    group: Option<String>,
) -> Result<(), String> {
    #[cfg(any(target_os = "macos", windows))]
    {
        let handle = app.clone();
        app.run_on_main_thread(move || platform::close(&handle, id.as_deref(), group.as_deref()))
            .map_err(|error| error.to_string())?;
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    let _ = (app, id, group);
    Ok(())
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    use base64::Engine as _;
    use block2::RcBlock;
    use objc2::{rc::Retained, runtime::Bool};
    use objc2_foundation::{
        ns_string, NSArray, NSBundle, NSDate, NSDictionary, NSError, NSString, NSURL,
    };
    use objc2_user_notifications::*;
    use std::{cell::RefCell, collections::HashMap, ptr::NonNull};

    thread_local! {
        static IN_FLIGHT: RefCell<HashMap<String, Submission>> = RefCell::default();
    }

    struct Submission {
        group: Option<String>,
        cancelled: bool,
        next: Option<Notice>,
    }

    const PREFIX: &str = "kode.notice:";

    fn center() -> Option<Retained<UNUserNotificationCenter>> {
        let bundle = NSBundle::mainBundle();
        if !objc2::available!(macos = 10.14)
            || bundle.bundleIdentifier().is_none()
            || !bundle.bundlePath().to_string().ends_with(".app")
        {
            return None;
        }
        Some(UNUserNotificationCenter::currentNotificationCenter())
    }

    pub fn show(app: &tauri::AppHandle, notice: Notice) {
        let Some(center) = center() else { return };
        if IN_FLIGHT.with_borrow_mut(|pending| {
            let Some(old) = pending.get_mut(&notice.id) else {
                return false;
            };
            old.cancelled = true;
            old.next = Some(notice.clone());
            true
        }) {
            return;
        }
        remove_ids(
            &center,
            &[NSString::from_str(&format!("{PREFIX}{}", notice.id))],
        );
        IN_FLIGHT.with_borrow_mut(|pending| {
            pending.insert(
                notice.id.clone(),
                Submission {
                    group: notice.group.clone(),
                    cancelled: false,
                    next: None,
                },
            )
        });
        let app = app.clone();
        let authorized = RcBlock::new(move |granted: Bool, _error: *mut NSError| {
            let handle = app.clone();
            let notice = notice.clone();
            let _ = app.run_on_main_thread(move || {
                if granted.as_bool() && !cancelled(&notice.id) {
                    deliver(&handle, notice, true);
                } else {
                    finish(&handle, &notice.id);
                }
            });
        });
        center.requestAuthorizationWithOptions_completionHandler(
            UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound,
            &authorized,
        );
    }

    fn cancelled(id: &str) -> bool {
        IN_FLIGHT.with_borrow(|pending| pending.get(id).is_none_or(|item| item.cancelled))
    }

    fn finish(app: &tauri::AppHandle, id: &str) {
        let item = IN_FLIGHT.with_borrow_mut(|pending| pending.remove(id));
        if let Some(item) = item {
            if item.cancelled {
                if let Some(center) = center() {
                    remove_ids(&center, &[NSString::from_str(&format!("{PREFIX}{id}"))]);
                }
            }
            if let Some(next) = item.next {
                show(app, next);
            }
        }
    }

    fn deliver(app: &tauri::AppHandle, notice: Notice, allow_attachment: bool) {
        let Some(center) = center() else { return };
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&notice.title));
        content.setBody(&NSString::from_str(&notice.body));
        if let Some(subtitle) = &notice.subtitle {
            content.setSubtitle(&NSString::from_str(subtitle));
        }
        if let Some(group) = &notice.group {
            content.setThreadIdentifier(&NSString::from_str(group));
        }
        if !notice.silent {
            content.setSound(Some(&UNNotificationSound::defaultSound()));
        }
        let route = match &notice.route {
            Route::Keyed(route) => (
                ns_string!("kode.bot-notification"),
                serde_json::to_string(route).unwrap_or_default(),
            ),
            Route::Report(session) => (
                ns_string!("kode.report-session"),
                session.unwrap_or_default().to_string(),
            ),
        };
        let timestamp =
            NSString::from_str(&NSDate::timeIntervalSinceReferenceDate_class().to_string());
        let value = NSString::from_str(&route.1);
        let severity = NSString::from_str(notice.severity.as_deref().unwrap_or_default());
        let info = NSDictionary::<NSString, NSString>::from_slices(
            &[
                route.0,
                ns_string!("kode.notification.time"),
                ns_string!("kode.notification.severity"),
            ],
            &[&value, &timestamp, &severity],
        );
        unsafe { content.setUserInfo(info.cast_unchecked()) };
        let file = allow_attachment
            .then(|| notification_attachment(app, &notice))
            .flatten();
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
        let id = NSString::from_str(&format!("{PREFIX}{}", notice.id));
        let request =
            UNNotificationRequest::requestWithIdentifier_content_trigger(&id, &content, None);
        let app = app.clone();
        let done = RcBlock::new(move |error: *mut NSError| {
            // The system imports the attachment before completing the request.
            let _keep_file_alive = &file;
            let failed = !error.is_null();
            let handle = app.clone();
            let notice = notice.clone();
            let _ = app.run_on_main_thread(move || {
                if failed && attached && !cancelled(&notice.id) {
                    deliver(&handle, notice, false);
                } else {
                    if failed && !cancelled(&notice.id) {
                        tracing::warn!("macOS rejected a bot notification");
                    }
                    finish(&handle, &notice.id);
                }
            });
        });
        center.addNotificationRequest_withCompletionHandler(&request, Some(&done));
    }

    fn remove_ids(center: &UNUserNotificationCenter, ids: &[Retained<NSString>]) {
        let ids = NSArray::from_retained_slice(ids);
        center.removePendingNotificationRequestsWithIdentifiers(&ids);
        center.removeDeliveredNotificationsWithIdentifiers(&ids);
    }

    pub fn close(_app: &tauri::AppHandle, id: Option<&str>, group: Option<&str>) {
        let Some(center) = center() else { return };
        let matches_id = |native: &str| {
            id.is_some_and(|id| native == id || native.strip_prefix("report:") == Some(id))
        };
        IN_FLIGHT.with_borrow_mut(|pending| {
            for (id, item) in pending {
                if matches_id(id) || group.is_some_and(|group| item.group.as_deref() == Some(group))
                {
                    item.cancelled = true;
                }
                if item.next.as_ref().is_some_and(|next| {
                    matches_id(id)
                        || group.is_some_and(|group| next.group.as_deref() == Some(group))
                }) {
                    item.next = None;
                }
            }
        });
        if let Some(id) = id.filter(|id| !id.is_empty()) {
            remove_ids(
                &center,
                &[
                    NSString::from_str(&format!("{PREFIX}{id}")),
                    NSString::from_str(&format!("{PREFIX}report:{id}")),
                    NSString::from_str(id),
                ],
            );
        }
        let Some(group) = group.filter(|g| !g.is_empty()) else {
            return;
        };
        let cutoff = NSDate::timeIntervalSinceReferenceDate_class();
        let group = group.to_owned();
        let pending_group = group.clone();
        let pending = RcBlock::new(move |requests: NonNull<NSArray<UNNotificationRequest>>| {
            let ids = unsafe { requests.as_ref() }
                .iter()
                .filter(|request| in_group(request, &pending_group, cutoff))
                .map(|request| request.identifier())
                .collect::<Vec<_>>();
            if !ids.is_empty() {
                UNUserNotificationCenter::currentNotificationCenter()
                    .removePendingNotificationRequestsWithIdentifiers(
                        &NSArray::from_retained_slice(&ids),
                    );
            }
        });
        center.getPendingNotificationRequestsWithCompletionHandler(&pending);
        let delivered = RcBlock::new(move |notices: NonNull<NSArray<UNNotification>>| {
            let ids = unsafe { notices.as_ref() }
                .iter()
                .map(|notice| notice.request())
                .filter(|request| in_group(request, &group, cutoff))
                .map(|request| request.identifier())
                .collect::<Vec<_>>();
            if !ids.is_empty() {
                UNUserNotificationCenter::currentNotificationCenter()
                    .removeDeliveredNotificationsWithIdentifiers(&NSArray::from_retained_slice(
                        &ids,
                    ));
            }
        });
        center.getDeliveredNotificationsWithCompletionHandler(&delivered);
    }

    fn in_group(request: &UNNotificationRequest, group: &str, cutoff: f64) -> bool {
        request.identifier().to_string().starts_with(PREFIX)
            && request.content().threadIdentifier().to_string() == group
            && request
                .content()
                .userInfo()
                .objectForKey(ns_string!("kode.notification.time"))
                .and_then(|value| value.downcast::<NSString>().ok())
                .and_then(|value| value.to_string().parse::<f64>().ok())
                .is_some_and(|timestamp| timestamp <= cutoff)
    }

    fn notification_attachment(
        app: &tauri::AppHandle,
        notice: &Notice,
    ) -> Option<tempfile::NamedTempFile> {
        let avatar = notice
            .avatar
            .as_deref()
            .filter(|avatar| avatar.len() < 2_000_000);
        if let Some(avatar) = avatar {
            let resolved = if avatar.starts_with("gallery/") {
                kode_engine::commands::resolve_bot_notification_avatar(avatar)
            } else {
                None
            };
            if let Some(file) = attachment_file(resolved.as_deref().unwrap_or(avatar)) {
                return Some(file);
            }
        }
        let agent = avatar
            .and_then(|avatar| {
                ["agent:", "icon:", "preset:"]
                    .iter()
                    .find_map(|prefix| avatar.strip_prefix(prefix))
            })
            .and_then(agent_asset)
            .or_else(|| notice.agent.as_deref().and_then(agent_asset))?;
        let asset = app
            .asset_resolver()
            .get(format!("backend-icons/{agent}.png"))?;
        resize_attachment(&asset.bytes)
    }

    fn agent_asset(agent: &str) -> Option<&'static str> {
        let agent = agent.to_ascii_lowercase();
        let agent = agent.strip_prefix("dsh:").unwrap_or(&agent);
        let agent = agent
            .strip_prefix("builtin-")
            .or_else(|| agent.strip_prefix("kode-"))
            .unwrap_or(agent);
        let agent = agent.strip_suffix("-cli").unwrap_or(agent);
        Some(match agent {
            "claude" | "tclaude" | "claude-code" | "claudecode" => "claudecode",
            "codex" | "tcodex" => "codex",
            "codebuddy" | "tcodebuddy" => "codebuddy",
            "cursor" | "cursor-agent" => "cursor",
            "copilot" | "github-copilot" | "githubcopilot" => "githubcopilot",
            "agy" | "antigravity" => "antigravity",
            "gemini" => "gemini",
            "opencode" => "opencode",
            "amp" => "amp",
            "grok" => "grok",
            "kimi" => "kimi",
            "pi" => "pi",
            "kiro" => "kiro",
            "droid" => "droid",
            _ => return None,
        })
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
        resize_attachment(&bytes)
    }

    fn resize_attachment(bytes: &[u8]) -> Option<tempfile::NamedTempFile> {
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

#[cfg(windows)]
mod platform {
    use super::*;
    use std::cell::RefCell;
    use std::collections::VecDeque;
    use std::hash::{DefaultHasher, Hash, Hasher};
    use tauri::Emitter;
    use windows::{
        core::{IInspectable, HSTRING},
        Data::Xml::Dom::XmlDocument,
        Foundation::TypedEventHandler,
        UI::Notifications::{ToastNotification, ToastNotificationManager},
    };

    thread_local! {
        static SHOWN: RefCell<VecDeque<(HSTRING, ToastNotification)>> = RefCell::default();
    }

    fn tag(value: &str) -> HSTRING {
        let mut hasher = DefaultHasher::new();
        value.hash(&mut hasher);
        HSTRING::from(format!("{:016x}", hasher.finish()))
    }

    fn app_id(app: &tauri::AppHandle) -> HSTRING {
        HSTRING::from(app.config().identifier.as_str())
    }

    fn xml(text: &str) -> String {
        text.chars()
            .filter(|c| !c.is_control() || matches!(c, '\n' | '\r' | '\t'))
            .fold(String::new(), |mut escaped, c| {
                match c {
                    '&' => escaped.push_str("&amp;"),
                    '<' => escaped.push_str("&lt;"),
                    '>' => escaped.push_str("&gt;"),
                    _ => escaped.push(c),
                }
                escaped
            })
    }

    pub fn show(app: &tauri::AppHandle, notice: Notice) {
        if let Err(error) = deliver(app, notice) {
            tracing::debug!(%error, "Windows bot notification could not be delivered");
        }
    }

    fn deliver(app: &tauri::AppHandle, notice: Notice) -> windows::core::Result<()> {
        let document = XmlDocument::new()?;
        let audio = if notice.silent {
            r#"<audio silent="true"/>"#
        } else {
            ""
        };
        document.LoadXml(&HSTRING::from(format!(
            "<toast><visual><binding template=\"ToastGeneric\"><text>{}</text><text>{}</text></binding></visual>{audio}</toast>",
            xml(&notice.title), xml(&notice.body),
        )))?;
        close(app, Some(&notice.id), None);
        let toast = ToastNotification::CreateToastNotification(&document)?;
        let tag = tag(&notice.id);
        toast.SetTag(&tag)?;
        if let Some(group) = &notice.group {
            toast.SetGroup(&self::tag(group))?;
        }
        let handle = app.clone();
        let route = notice.route;
        toast.Activated(&TypedEventHandler::<ToastNotification, IInspectable>::new(
            move |_, _| {
                let app = handle.clone();
                let route = route.clone();
                let _ = handle.run_on_main_thread(move || match route {
                    Route::Keyed(route) => {
                        crate::extensions::bot_notifications::route_click(&app, route)
                    }
                    Route::Report(session) => {
                        let _ = crate::commands::ensure_main_window(&app);
                        if let Some(id) = session {
                            let _ = app.emit_to("main", "bot-notification-click", id);
                        }
                    }
                });
                Ok(())
            },
        ))?;
        let notifier = ToastNotificationManager::CreateToastNotifierWithId(&app_id(app))?;
        notifier.Show(&toast)?;
        SHOWN.with_borrow_mut(|shown| {
            shown.push_back((tag, toast));
            if shown.len() > 64 {
                if let Some((_, old)) = shown.pop_front() {
                    let _ = notifier.Hide(&old);
                }
            }
        });
        Ok(())
    }

    pub fn close(app: &tauri::AppHandle, id: Option<&str>, group: Option<&str>) {
        let app = app_id(app);
        let group = group.filter(|group| !group.is_empty()).map(tag);
        let ids = id
            .filter(|id| !id.is_empty())
            .map(|id| [tag(id), tag(&format!("report:{id}"))]);
        SHOWN.with_borrow_mut(|shown| {
            if let Ok(notifier) = ToastNotificationManager::CreateToastNotifierWithId(&app) {
                shown.retain(|(id, toast)| {
                    let matches = ids.as_ref().is_some_and(|ids| ids.contains(id))
                        || group
                            .as_ref()
                            .is_some_and(|group| toast.Group().as_ref().ok() == Some(group));
                    if matches {
                        let _ = notifier.Hide(toast);
                    }
                    !matches
                });
            }
        });
        if let Ok(history) = ToastNotificationManager::History() {
            if let Some(group) = group {
                let _ = history.RemoveGroupWithId(&group, &app);
            }
            if let (Some(ids), Ok(notices)) = (ids, history.GetHistoryWithId(&app)) {
                for toast in notices {
                    if let (Ok(tag), Ok(group)) = (toast.Tag(), toast.Group()) {
                        if ids.contains(&tag) {
                            let _ = history.RemoveGroupedTagWithId(&tag, &group, &app);
                        }
                    }
                }
            }
        }
    }
}
