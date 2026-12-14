use std::collections::VecDeque;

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

pub fn show_from_feed(app: &AppHandle, message: &Value) {
    if let Some(notice) = Notice::from_feed(message) {
        notice.show(app);
    }
}

struct Notice {
    pub route: ClickRoute,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    title: String,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    body: String,
}

impl Notice {
    fn from_feed(message: &Value) -> Option<Self> {
        if message["extension"] != "kode" || message["type"] != "notify" {
            return None;
        }
        let route = serde_json::from_value::<ClickRoute>(message.clone()).ok()?;
        if route.bot.is_empty() || route.notification_id.is_empty() {
            return None;
        }
        Some(Self {
            route,
            title: message["title"].as_str()?.into(),
            body: message["body"].as_str()?.into(),
        })
    }

    fn show(self, app: &AppHandle) {
        #[cfg(target_os = "macos")]
        macos::show(app, self);
        #[cfg(not(target_os = "macos"))]
        let _ = (self, app);
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::cell::OnceCell;

    use block2::{DynBlock, RcBlock};
    use objc2::rc::Retained;
    use objc2::runtime::{Bool, ProtocolObject};
    use objc2::{define_class, msg_send, AnyThread, DefinedClass};
    use objc2_foundation::{
        ns_string, NSBundle, NSDictionary, NSError, NSObject, NSObjectProtocol, NSString,
    };
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNMutableNotificationContent, UNNotification,
        UNNotificationDefaultActionIdentifier, UNNotificationPresentationOptions,
        UNNotificationRequest, UNNotificationResponse, UNUserNotificationCenter,
        UNUserNotificationCenterDelegate,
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
                _notice: &UNNotification,
                completion: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
            ) {
                let options = if objc2::available!(macos = 11.0) {
                    UNNotificationPresentationOptions::Banner
                        | UNNotificationPresentationOptions::List
                } else {
                    #[allow(deprecated)]
                    {
                        UNNotificationPresentationOptions::Alert
                    }
                };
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
                    } else if let Some((_, session)) = response.notification().request().identifier().to_string()
                        .strip_prefix("kode.bot.").and_then(|id| id.rsplit_once('.'))
                    {
                        // Rich main-turn reports use the runtime's numeric session id.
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

    fn route_click(app: &AppHandle, route: ClickRoute) {
        let clicks = app.state::<PendingClicks>();
        {
            let mut queue = clicks.0.lock();
            if queue.len() >= 32 {
                queue.pop_front();
            }
            queue.push_back(route.clone());
        }
        if let Err(error) = crate::commands::ensure_main_window(app) {
            tracing::warn!(%error, "could not focus the bot notification window");
        }
        let _ = app.emit_to("main", "bot-notification-clicked", route);
    }

    pub(super) fn show(app: &AppHandle, notice: Notice) {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if !DELEGATE.with(|delegate| delegate.get().is_some()) {
                return;
            }
            let authorization = RcBlock::new(move |granted: Bool, _error: *mut NSError| {
                if granted.as_bool() {
                    let notice = Notice {
                        route: notice.route.clone(),
                        title: notice.title.clone(),
                        body: notice.body.clone(),
                    };
                    let _ = handle.run_on_main_thread(move || deliver(notice));
                }
            });
            UNUserNotificationCenter::currentNotificationCenter()
                .requestAuthorizationWithOptions_completionHandler(
                    UNAuthorizationOptions::Alert,
                    &authorization,
                );
        });
    }

    fn deliver(notice: Notice) {
        let Ok(route) = serde_json::to_string(&notice.route) else {
            return;
        };
        let value = NSString::from_str(&route);
        // String keys and values are valid property list types for persistent userInfo.
        let info = NSDictionary::<NSString, NSString>::from_slices(
            &[ns_string!("kode.bot-notification")],
            &[&value],
        );
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&notice.title));
        content.setBody(&NSString::from_str(&notice.body));
        unsafe { content.setUserInfo(info.cast_unchecked()) };
        let identifier = NSString::from_str(&notice.route.notification_id);
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &identifier,
            &content,
            None,
        );
        let on_error = RcBlock::new(|error: *mut NSError| {
            if let Some(error) = unsafe { error.as_ref() } {
                tracing::debug!(%error, "macOS bot notification could not be delivered");
            }
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .addNotificationRequest_withCompletionHandler(&request, Some(&on_error));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_routable_kode_bot_notices_reach_the_system_carrier() {
        let mut message = json!({"extension":"kode","type":"notify","bot":"bot_x",
            "session_id":null,"notification_id":"notice_x","title":"Title","body":"Body"});
        let notice = Notice::from_feed(&message).unwrap();
        assert_eq!(
            notice.route,
            ClickRoute {
                bot: "bot_x".into(),
                session_id: None,
                notification_id: "notice_x".into(),
            }
        );
        assert_eq!(
            serde_json::from_value::<ClickRoute>(json!(notice.route)).unwrap(),
            notice.route
        );
        message["extension"] = json!("third-party");
        assert!(Notice::from_feed(&message).is_none());
        message["extension"] = json!("kode");
        message.as_object_mut().unwrap().remove("notification_id");
        assert!(Notice::from_feed(&message).is_none());
    }
}
