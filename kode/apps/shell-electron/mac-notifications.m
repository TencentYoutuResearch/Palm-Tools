#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#include <node_api.h>

static napi_threadsafe_function events;
static NSString *const prefix = @"kode-bot-";

static void Deliver(napi_env env, napi_value callback, void *context, void *data) {
  NSArray<NSString *> *event = (__bridge_transfer NSArray *)data;
  if (!env || !callback) return;
  napi_value args[2], receiver;
  napi_get_undefined(env, &receiver);
  for (NSUInteger i = 0; i < 2; ++i)
    napi_create_string_utf8(env, event[i].UTF8String, NAPI_AUTO_LENGTH, &args[i]);
  napi_call_function(env, receiver, callback, 2, args, NULL);
}

static void Emit(NSString *identifier, NSString *kind) {
  void *data = (__bridge_retained void *)@[identifier, kind];
  if (napi_call_threadsafe_function(events, data, napi_tsfn_nonblocking) != napi_ok)
    CFRelease(data);
}

@interface KodeNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@property (weak) id<UNUserNotificationCenterDelegate> previous;
@end

@implementation KodeNotificationDelegate
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))complete {
  if ([notification.request.identifier hasPrefix:prefix]) {
    complete(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList);
  } else if ([self.previous respondsToSelector:_cmd]) {
    [self.previous userNotificationCenter:center willPresentNotification:notification withCompletionHandler:complete];
  } else {
    complete(UNNotificationPresentationOptionNone);
  }
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
 didReceiveNotificationResponse:(UNNotificationResponse *)response
          withCompletionHandler:(void (^)(void))complete {
  NSString *identifier = response.notification.request.identifier;
  if ([identifier hasPrefix:prefix]) {
    if ([response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier])
      Emit(identifier, @"click");
    complete();
  } else if ([self.previous respondsToSelector:_cmd]) {
    [self.previous userNotificationCenter:center didReceiveNotificationResponse:response withCompletionHandler:complete];
  } else {
    complete();
  }
}
@end

static KodeNotificationDelegate *delegate;

static NSString *ReadString(napi_env env, napi_value value) {
  size_t size;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &size) != napi_ok || size > 8192) return nil;
  NSMutableData *buffer = [NSMutableData dataWithLength:size + 1];
  napi_get_value_string_utf8(env, value, buffer.mutableBytes, size + 1, &size);
  return [[NSString alloc] initWithBytes:buffer.bytes length:size encoding:NSUTF8StringEncoding];
}

static napi_value Configure(napi_env env, napi_callback_info info) {
  napi_value callback, label;
  size_t argc = 1;
  napi_get_cb_info(env, info, &argc, &callback, NULL, NULL);
  if (events || argc != 1) return NULL;
  napi_create_string_utf8(env, "Kode notification events", NAPI_AUTO_LENGTH, &label);
  if (napi_create_threadsafe_function(env, callback, NULL, label, 0, 1, NULL, NULL, NULL, Deliver, &events) == napi_ok)
    napi_unref_threadsafe_function(env, events);
  return NULL;
}

static napi_value Show(napi_env env, napi_callback_info info) {
  napi_value args[4], result;
  size_t argc = 4;
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);
  napi_get_boolean(env, false, &result);
  if (!events || argc != 4 || ![NSBundle.mainBundle.bundleIdentifier isEqualToString:@"com.tencent.kode.electron"])
    return result;
  NSString *identifier = ReadString(env, args[0]);
  NSString *title = ReadString(env, args[1]);
  NSString *body = ReadString(env, args[2]);
  NSString *path = ReadString(env, args[3]);
  if (![identifier hasPrefix:prefix] || !title || !body || !path.length) return result;

  @try {
    UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
    UNNotificationAttachment *attachment = [UNNotificationAttachment attachmentWithIdentifier:identifier
      URL:[NSURL fileURLWithPath:path] options:nil error:NULL];
    if (!center || !attachment) return result;
    if (!delegate) delegate = [KodeNotificationDelegate new];
    if (center.delegate != delegate) {
      delegate.previous = center.delegate;
      center.delegate = delegate;
    }
    UNMutableNotificationContent *content = [UNMutableNotificationContent new];
    content.title = title;
    content.body = body;
    content.attachments = @[attachment];
    UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:identifier content:content trigger:nil];
    [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert completionHandler:^(BOOL granted, NSError *error) {
      if (!granted || error) {
        Emit(identifier, @"failed");
        return;
      }
      [center addNotificationRequest:request withCompletionHandler:^(NSError *failure) {
        Emit(identifier, failure ? @"failed" : @"submitted");
      }];
    }];
    napi_get_boolean(env, true, &result);
  } @catch (NSException *exception) {
    return result;
  }
  return result;
}

static napi_value Close(napi_env env, napi_callback_info info) {
  napi_value arg;
  size_t argc = 1;
  napi_get_cb_info(env, info, &argc, &arg, NULL, NULL);
  NSString *identifier = argc == 1 ? ReadString(env, arg) : nil;
  if ([identifier hasPrefix:prefix]) {
    UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
    [center removePendingNotificationRequestsWithIdentifiers:@[identifier]];
    [center removeDeliveredNotificationsWithIdentifiers:@[identifier]];
  }
  return NULL;
}

NAPI_MODULE_INIT() {
  napi_property_descriptor methods[] = {
    { .utf8name = "configure", .method = Configure },
    { .utf8name = "show", .method = Show },
    { .utf8name = "close", .method = Close },
  };
  napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
  return exports;
}
