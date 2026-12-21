#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#include <node_api.h>

static napi_threadsafe_function events;
static NSString *const prefix = @"kode-bot-";
static NSString *const requestToken = @"kode.notification.token";
static NSString *const requestTime = @"kode.notification.time";

static void Deliver(napi_env env, napi_value callback, void *context, void *data) {
  NSArray<NSString *> *event = (__bridge_transfer NSArray *)data;
  if (!env || !callback) return;
  napi_value args[3], receiver;
  napi_get_undefined(env, &receiver);
  for (NSUInteger i = 0; i < 3; ++i)
    napi_create_string_utf8(env, event[i].UTF8String, NAPI_AUTO_LENGTH, &args[i]);
  napi_call_function(env, receiver, callback, 3, args, NULL);
}

static void Emit(NSString *identifier, NSString *kind, NSString *token) {
  void *data = (__bridge_retained void *)@[identifier, kind, token ?: @""];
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
    UNNotificationPresentationOptions options = UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList;
    if (notification.request.content.sound) options |= UNNotificationPresentationOptionSound;
    complete(options);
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
      Emit(identifier, @"click", response.notification.request.content.userInfo[requestToken]);
    complete();
  } else if ([self.previous respondsToSelector:_cmd]) {
    [self.previous userNotificationCenter:center didReceiveNotificationResponse:response withCompletionHandler:complete];
  } else {
    complete();
  }
}
@end

static KodeNotificationDelegate *delegate;
static NSMutableDictionary<NSString *, NSString *> *submissions;

static NSString *ReadString(napi_env env, napi_value value) {
  size_t size;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &size) != napi_ok) return nil;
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
  napi_value args[8], result;
  size_t argc = 8;
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);
  napi_get_boolean(env, false, &result);
  if (!events || argc != 8 || ![NSBundle.mainBundle.bundleIdentifier isEqualToString:@"com.tencent.kode.electron"])
    return result;
  NSString *identifier = ReadString(env, args[0]);
  NSString *title = ReadString(env, args[1]);
  NSString *body = ReadString(env, args[2]);
  NSString *path = ReadString(env, args[3]);
  NSString *subtitle = ReadString(env, args[4]);
  NSString *group = ReadString(env, args[5]);
  bool silent = false;
  napi_get_value_bool(env, args[6], &silent);
  NSString *token = ReadString(env, args[7]);
  if (![identifier hasPrefix:prefix] || !title || !body || !path || !subtitle || !group || !token.length) return result;

  @try {
    UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
    if (!center) return result;
    if (!delegate) delegate = [KodeNotificationDelegate new];
    if (center.delegate != delegate) {
      delegate.previous = center.delegate;
      center.delegate = delegate;
    }
    UNMutableNotificationContent *content = [UNMutableNotificationContent new];
    content.title = title;
    content.subtitle = subtitle;
    content.body = body;
    content.threadIdentifier = group;
    content.userInfo = @{requestToken: token, requestTime: @([NSDate timeIntervalSinceReferenceDate])};
    if (!silent) content.sound = UNNotificationSound.defaultSound;
    if (path.length) {
      UNNotificationAttachment *attachment = [UNNotificationAttachment attachmentWithIdentifier:@"avatar"
        URL:[NSURL fileURLWithPath:path] options:nil error:NULL];
      if (attachment) content.attachments = @[attachment];
    }
    UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:identifier content:content trigger:nil];
    if (!submissions) submissions = [NSMutableDictionary new];
    submissions[identifier] = token;
    [center requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound) completionHandler:^(BOOL granted, NSError *error) {
      dispatch_async(dispatch_get_main_queue(), ^{
        if (![submissions[identifier] isEqualToString:token] || !granted || error) {
          [submissions removeObjectForKey:identifier];
          Emit(identifier, @"failed", token);
          return;
        }
        [center addNotificationRequest:request withCompletionHandler:^(NSError *failure) {
          dispatch_async(dispatch_get_main_queue(), ^{
            [submissions removeObjectForKey:identifier];
            Emit(identifier, failure ? @"failed" : @"submitted", token);
          });
        }];
      });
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
    [submissions removeObjectForKey:identifier];
    UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
    [center removePendingNotificationRequestsWithIdentifiers:@[identifier]];
    [center removeDeliveredNotificationsWithIdentifiers:@[identifier]];
  }
  return NULL;
}

static BOOL InGroup(UNNotificationRequest *request, NSString *group, NSTimeInterval cutoff) {
  return [request.identifier hasPrefix:prefix] &&
    [request.content.threadIdentifier isEqualToString:group] &&
    [request.content.userInfo[requestTime] doubleValue] <= cutoff;
}

static napi_value CloseGroup(napi_env env, napi_callback_info info) {
  napi_value arg;
  size_t argc = 1;
  napi_get_cb_info(env, info, &argc, &arg, NULL, NULL);
  NSString *group = argc == 1 ? ReadString(env, arg) : nil;
  if (!group.length) return NULL;
  UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
  NSTimeInterval cutoff = [NSDate timeIntervalSinceReferenceDate];
  [center getPendingNotificationRequestsWithCompletionHandler:^(NSArray<UNNotificationRequest *> *requests) {
    NSMutableArray<NSString *> *ids = [NSMutableArray new];
    for (UNNotificationRequest *request in requests)
      if (InGroup(request, group, cutoff)) [ids addObject:request.identifier];
    if (ids.count) [center removePendingNotificationRequestsWithIdentifiers:ids];
  }];
  [center getDeliveredNotificationsWithCompletionHandler:^(NSArray<UNNotification *> *notifications) {
    NSMutableArray<NSString *> *ids = [NSMutableArray new];
    for (UNNotification *notification in notifications)
      if (InGroup(notification.request, group, cutoff)) [ids addObject:notification.request.identifier];
    if (ids.count) [center removeDeliveredNotificationsWithIdentifiers:ids];
  }];
  return NULL;
}

NAPI_MODULE_INIT() {
  napi_property_descriptor methods[] = {
    { .utf8name = "configure", .method = Configure },
    { .utf8name = "show", .method = Show },
    { .utf8name = "close", .method = Close },
    { .utf8name = "closeGroup", .method = CloseGroup },
  };
  napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
  return exports;
}
