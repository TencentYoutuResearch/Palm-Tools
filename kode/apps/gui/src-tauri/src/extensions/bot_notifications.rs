use std::collections::VecDeque;

use crate::bot_notifications::{self, Notice};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager, State, Webview};

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct ClickRoute {
    pub bot: String,
    pub session_id: Option<String>,
    pub notification_id: String,
}

#[derive(Default)]
pub struct PendingClicks(Mutex<VecDeque<ClickRoute>>);

pub fn install(app: &AppHandle) {
    app.manage(PendingClicks::default());
    #[cfg(target_os = "macos")]
    macos::install(app);
}

/// Listen for `bot-notification-clicked`, then drain this queue both on mount
/// and on each event. The payload can arrive before the webview first loads.
#[tauri::command]
pub fn take_bot_notification_clicks(
    webview: Webview,
    clicks: State<'_, PendingClicks>,
) -> Result<Vec<ClickRoute>, String> {
    // The main window can also contain an embedded DSH webview.
    if webview.label() != "main" {
        return Err("main webview required".into());
    }
    Ok(clicks.0.lock().drain(..).collect())
}

#[derive(Debug, PartialEq, Eq)]
enum CloseTarget<'a> {
    Id(&'a str),
    Group(&'a str),
}

fn close_target_from_feed(message: &Value) -> Option<CloseTarget<'_>> {
    if message["extension"] != "kode" || message["type"] != "notification-close" {
        return None;
    }
    let bot = message["bot"].as_str().filter(|s| !s.trim().is_empty())?;
    let group = message["group"].as_str()?;
    if group.strip_prefix("bot:") != Some(bot) {
        return None;
    }
    match message.get("target_id") {
        None => Some(CloseTarget::Group(group)),
        Some(id) => Some(CloseTarget::Id(
            id.as_str().filter(|s| !s.trim().is_empty())?,
        )),
    }
}

pub fn show_from_feed(app: &AppHandle, message: &Value) {
    if let Some(target) = close_target_from_feed(message) {
        let (id, group) = match target {
            CloseTarget::Id(id) => (Some(id.to_owned()), None),
            CloseTarget::Group(group) => (None, Some(group.to_owned())),
        };
        let _ = bot_notifications::close(app, id, group);
        return;
    }
    if message["extension"] == "kode"
        && message["type"] == "bot-notifications-updated"
        && message["notification_unread"].as_u64() == Some(0)
    {
        let group = message["threadIdentifier"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| message["group"].as_str().filter(|s| !s.is_empty()))
            .map(str::to_owned)
            .or_else(|| message["bot"].as_str().map(|bot| format!("bot:{bot}")));
        let _ = bot_notifications::close(app, None, group);
        return;
    }
    if let Some(notice) = Notice::from_feed(message) {
        let _ = bot_notifications::show(app, notice);
    }
}

#[cfg(any(target_os = "macos", windows))]
pub(crate) fn route_click(app: &AppHandle, route: ClickRoute) {
    use tauri::Emitter;
    let clicks = app.state::<PendingClicks>();
    {
        let mut queue = clicks.0.lock();
        if queue.len() >= 64 {
            queue.pop_front();
        }
        queue.push_back(route.clone());
    }
    if let Err(error) = crate::commands::ensure_main_window(app) {
        tracing::warn!(%error, "could not focus the bot notification window");
    }
    let _ = app.emit_to("main", "bot-notification-clicked", route);
}

#[cfg(target_os = "macos")]
mod macos {
    use std::cell::OnceCell;

    use block2::DynBlock;
    use objc2::rc::Retained;
    use objc2::runtime::ProtocolObject;
    use objc2::{define_class, msg_send, AnyThread, DefinedClass};
    use objc2_foundation::{ns_string, NSBundle, NSObject, NSObjectProtocol, NSString};
    use objc2_user_notifications::{
        UNNotification, UNNotificationDefaultActionIdentifier, UNNotificationPresentationOptions,
        UNNotificationResponse, UNUserNotificationCenter, UNUserNotificationCenterDelegate,
    };
    use tauri::Emitter;

    use super::*;

    thread_local! {
        // The center's delegate property is weak.
        static DELEGATE: OnceCell<Retained<Delegate>> = const { OnceCell::new() };
    }

    define_class!(
        // NSObject has no additional subclass invariants; the ivar is a thread-safe handle.
        #[unsafe(super = NSObject)]
        #[ivars = AppHandle]
        struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        unsafe impl UNUserNotificationCenterDelegate for Delegate {
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn present(
                &self,
                _center: &UNUserNotificationCenter,
                notice: &UNNotification,
                completion: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
            ) {
                let mut options = if objc2::available!(macos = 11.0) {
                    UNNotificationPresentationOptions::Banner
                        | UNNotificationPresentationOptions::List
                } else {
                    #[allow(deprecated)]
                    {
                        UNNotificationPresentationOptions::Alert
                    }
                };
                if notice.request().content().sound().is_some() {
                    options |= UNNotificationPresentationOptions::Sound;
                }
                completion.call((options,));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn clicked(
                &self,
                _center: &UNUserNotificationCenter,
                response: &UNNotificationResponse,
                completion: &DynBlock<dyn Fn()>,
            ) {
                if *response.actionIdentifier() == *unsafe { UNNotificationDefaultActionIdentifier }
                {
                    let info = response.notification().request().content().userInfo();
                    let route = info
                        .objectForKey(ns_string!("kode.bot-notification"))
                        .and_then(|object| object.downcast::<NSString>().ok())
                        .and_then(|json| {
                            serde_json::from_str::<ClickRoute>(&json.to_string()).ok()
                        });
                    if let Some(route) = route {
                        let app = self.ivars().clone();
                        let window_app = app.clone();
                        let _ = app.run_on_main_thread(move || route_click(&window_app, route));
                    } else if let Some(session) = info
                        .objectForKey(ns_string!("kode.report-session"))
                        .and_then(|value| value.downcast::<NSString>().ok())
                        .map(|value| value.to_string())
                        .or_else(|| {
                            response
                                .notification()
                                .request()
                                .identifier()
                                .to_string()
                                .strip_prefix("kode.bot.")
                                .and_then(|id| id.rsplit_once('.'))
                                .map(|(_, id)| id.to_owned())
                        })
                    {
                        let id = session.parse::<u64>().ok().filter(|id| *id != 0);
                        let app = self.ivars().clone();
                        let window_app = app.clone();
                        let _ = app.run_on_main_thread(move || {
                            let _ = crate::commands::ensure_main_window(&window_app);
                            if let Some(id) = id {
                                let _ = window_app.emit_to("main", "bot-notification-click", id);
                            }
                        });
                    }
                }
                completion.call(());
            }
        }
    );

    pub(super) fn install(app: &AppHandle) {
        // UNUserNotificationCenter raises an Objective-C exception in unbundled builds.
        let bundle = NSBundle::mainBundle();
        if !objc2::available!(macos = 10.14)
            || bundle.bundleIdentifier().is_none()
            || bundle.bundleURL().pathExtension().as_deref() != Some(ns_string!("app"))
        {
            return;
        }
        DELEGATE.with(|slot| {
            let delegate = slot.get_or_init(|| {
                let this = Delegate::alloc().set_ivars(app.clone());
                // NSObject's initializer preserves the initialized Rust ivars.
                unsafe { msg_send![super(this), init] }
            });
            UNUserNotificationCenter::currentNotificationCenter()
                .setDelegate(Some(ProtocolObject::from_ref(&**delegate)));
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn notification_close_feed_selects_only_id_or_group() {
        let mut message = json!({
            "type":"notification-close", "extension":"kode", "bot":"kit", "group":"bot:kit",
        });
        assert_eq!(
            close_target_from_feed(&message),
            Some(CloseTarget::Group("bot:kit"))
        );
        message["target_id"] = json!("notice-42");
        assert_eq!(
            close_target_from_feed(&message),
            Some(CloseTarget::Id("notice-42"))
        );
        for invalid in [json!(null), json!(""), json!(" "), json!(42), json!({})] {
            message["target_id"] = invalid;
            assert_eq!(close_target_from_feed(&message), None);
        }
        message.as_object_mut().unwrap().remove("target_id");
        message["group"] = json!("bot:other");
        assert_eq!(close_target_from_feed(&message), None);
        message["group"] = json!("bot:kit");
        message["extension"] = json!("third-party");
        assert_eq!(close_target_from_feed(&message), None);
    }

    #[test]
    fn only_routable_kode_bot_notices_reach_the_system_carrier() {
        let mut message = json!({"extension":"kode","type":"notify","bot":"bot_x",
            "session_id":null,"notification_id":"notice_x","title":"Title","body":"Body"});
        let notice = Notice::from_feed(&message).unwrap();
        let crate::bot_notifications::Route::Keyed(route) = notice.route else {
            panic!("expected keyed route")
        };
        assert_eq!(
            route,
            ClickRoute {
                bot: "bot_x".into(),
                session_id: None,
                notification_id: "notice_x".into(),
            }
        );
        assert_eq!(
            serde_json::from_value::<ClickRoute>(json!(route)).unwrap(),
            route
        );
        message["extension"] = json!("third-party");
        assert!(Notice::from_feed(&message).is_none());
        message["extension"] = json!("kode");
        message.as_object_mut().unwrap().remove("notification_id");
        assert!(Notice::from_feed(&message).is_none());
    }
}
