#import "assist_core.h"

#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CommonCrypto/CommonDigest.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <libproc.h>
#import <pthread.h>
#import <stdatomic.h>
#import <string.h>
#import <unistd.h>

static _Atomic uint64_t g_revocation_seq = 1;
static _Atomic bool g_stop_flag = false;
static _Atomic bool g_paused_flag = false;
static _Atomic bool g_ownership_lost_flag = false;
static _Atomic bool g_tap_healthy = false;
static _Atomic uint64_t g_last_target_input_ns = 0;
static _Atomic uint64_t g_last_revocation_latency_ns = 0;
static _Atomic int32_t g_target_pid = 0;
static _Atomic bool g_emergency_shortcut_enabled = false;
static _Atomic bool g_edit_in_flight = false;

static pthread_mutex_t g_observer_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_t g_observer_thread;
static bool g_observer_running = false;
static CFRunLoopRef g_observer_runloop = NULL;
static CFMachPortRef g_event_tap = NULL;

static void sha256_hex_nsstring(NSString *value, char *out_hex, size_t out_len) {
  if (out_hex == NULL || out_len < 65) return;
  NSData *data = [(value ?: @"") dataUsingEncoding:NSUTF8StringEncoding];
  unsigned char digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
  for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) {
    snprintf(out_hex + i * 2, out_len - (size_t)(i * 2), "%02x", digest[i]);
  }
  out_hex[64] = '\0';
}

static bool is_ime_process_path(const char *path) {
  if (path == NULL || path[0] == '\0') return false;
  if (strncmp(path, "/Library/Input Methods/", 23) == 0) return true;
  if (strncmp(path, "/System/Library/Input Methods/", 30) == 0) return true;
  const char *home = getenv("HOME");
  if (home != NULL && home[0] != '\0') {
    char user_ime[ASSIST_PATH_MAX];
    snprintf(user_ime, sizeof(user_ime), "%s/Library/Input Methods/", home);
    if (strncmp(path, user_ime, strlen(user_ime)) == 0) return true;
  }
  return false;
}

void assist_check_permissions(AssistPermissions *out_perms) {
  if (out_perms == NULL) return;
  out_perms->accessibility = AXIsProcessTrusted() ? true : false;
  out_perms->screen_recording = CGPreflightScreenCaptureAccess() ? true : false;
  out_perms->input_monitoring = CGPreflightListenEventAccess() ? true : false;
}

AssistInputDecision assist_classify_input_event(
  int64_t cg_event_type,
  int64_t f41_source_pid,
  int64_t f87_raw,
  int64_t f42_user_data,
  int64_t f45_target_pid,
  bool is_ax_without_cgevent,
  const char *source_path,
  AssistControlKind control_kind,
  int32_t target_app_pid,
  int32_t frontmost_pid,
  int32_t hit_window_pid
) {
  (void)f42_user_data;

  /* Rule 1: Revoke first — always honor Stop, bar closure, emergency shortcut, and Take over
     before any input filtering, including AX-without-CGEvent, synthetic, or unattributed input. */
  if (control_kind == ASSIST_CONTROL_STOP
      || control_kind == ASSIST_CONTROL_BAR_CLOSE
      || control_kind == ASSIST_CONTROL_EMERGENCY_SHORTCUT) {
    return ASSIST_INPUT_REVOKE_TERMINATE;
  }
  if (control_kind == ASSIST_CONTROL_TAKEOVER) {
    return ASSIST_INPUT_REVOKE_PAUSE;
  }

  /* Rule 2: Grant / advance controls require fresh intentional input on the helper's own
     matching control with f41 == 0 and f87 != 0, rejecting AX-without-CGEvent and synthetic/unattributed input. */
  if (control_kind == ASSIST_CONTROL_START
      || control_kind == ASSIST_CONTROL_RESUME
      || control_kind == ASSIST_CONTROL_NEXT
      || control_kind == ASSIST_CONTROL_DISAMBIGUATE
      || control_kind == ASSIST_CONTROL_RECOVERY) {
    if (is_ax_without_cgevent) {
      return ASSIST_INPUT_GRANT_REJECTED;
    }
    if (f41_source_pid == 0 && f87_raw != 0) {
      return ASSIST_INPUT_GRANT_ACCEPTED;
    }
    return ASSIST_INPUT_GRANT_REJECTED;
  }

  /* Rule 3: Pass through kCGEventSystemDefined (14) media keys and macOS IMEs. */
  if (cg_event_type == 14 /* NX_SYSDEFINED / kCGEventSystemDefined */) {
    return ASSIST_INPUT_ALLOW_PASSTHROUGH;
  }
  if (is_ime_process_path(source_path)) {
    return ASSIST_INPUT_ALLOW_PASSTHROUGH;
  }

  /* Hardware pointer motion alone does not interfere with background work. */
  if (cg_event_type == kCGEventMouseMoved && f41_source_pid == 0 && f87_raw != 0) {
    return ASSIST_INPUT_OTHER_APP_BENIGN;
  }

  /* Distinguish activity reliably confined to another app from intervention in the selected app. */
  if (target_app_pid > 0) {
    bool is_pointer = (cg_event_type == kCGEventLeftMouseDown
                       || cg_event_type == kCGEventLeftMouseUp
                       || cg_event_type == kCGEventRightMouseDown
                       || cg_event_type == kCGEventRightMouseUp
                       || cg_event_type == kCGEventScrollWheel
                       || cg_event_type == kCGEventOtherMouseDown);
    bool is_key = (cg_event_type == kCGEventKeyDown
                   || cg_event_type == kCGEventKeyUp
                   || cg_event_type == kCGEventFlagsChanged);

    if (f45_target_pid > 0 && f45_target_pid == target_app_pid) {
      return ASSIST_INPUT_TARGET_INTERFERENCE;
    }
    if (is_pointer) {
      if (hit_window_pid == target_app_pid) return ASSIST_INPUT_TARGET_INTERFERENCE;
      if (hit_window_pid > 0 && hit_window_pid != target_app_pid && (f45_target_pid == 0 || f45_target_pid == hit_window_pid)) {
        return ASSIST_INPUT_OTHER_APP_BENIGN;
      }
      /* Uncertain destination -> fail closed as interference. */
      return ASSIST_INPUT_TARGET_INTERFERENCE;
    }
    if (is_key) {
      if (frontmost_pid == target_app_pid) return ASSIST_INPUT_TARGET_INTERFERENCE;
      if (frontmost_pid > 0 && frontmost_pid != target_app_pid && (f45_target_pid == 0 || f45_target_pid == frontmost_pid)) {
        return ASSIST_INPUT_OTHER_APP_BENIGN;
      }
      return ASSIST_INPUT_TARGET_INTERFERENCE;
    }
  }

  return ASSIST_INPUT_TARGET_INTERFERENCE;
}

static int32_t frontmost_app_pid_fast(void) {
  NSRunningApplication *front = [[NSWorkspace sharedWorkspace] frontmostApplication];
  return front ? (int32_t)front.processIdentifier : -1;
}

static int32_t hit_test_window_pid(CGPoint pt) {
  CFArrayRef list = CGWindowListCopyWindowInfo(
    kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
    kCGNullWindowID
  );
  if (list == NULL) return -1;
  int32_t owner_pid = -1;
  CFIndex count = CFArrayGetCount(list);
  for (CFIndex i = 0; i < count; i++) {
    CFDictionaryRef info = (CFDictionaryRef)CFArrayGetValueAtIndex(list, i);
    CFDictionaryRef bounds_dict = (CFDictionaryRef)CFDictionaryGetValue(info, kCGWindowBounds);
    CGRect bounds = CGRectZero;
    if (bounds_dict != NULL && CGRectMakeWithDictionaryRepresentation(bounds_dict, &bounds)) {
      if (CGRectContainsPoint(bounds, pt)) {
        CFNumberRef pid_num = (CFNumberRef)CFDictionaryGetValue(info, kCGWindowOwnerPID);
        if (pid_num != NULL) {
          CFNumberGetValue(pid_num, kCFNumberSInt32Type, &owner_pid);
        }
        break;
      }
    }
  }
  CFRelease(list);
  return owner_pid;
}

static CGEventRef event_tap_callback(
  CGEventTapProxy proxy,
  CGEventType type,
  CGEventRef event,
  void *refcon
) {
  (void)proxy;
  (void)refcon;

  if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
    atomic_store(&g_tap_healthy, false);
    atomic_fetch_add(&g_revocation_seq, 1);
    return event;
  }

  uint64_t event_start_ns = assist_monotonic_ns();
  int64_t f41 = CGEventGetIntegerValueField(event, kCGEventSourceUnixProcessID);
  int64_t f87 = CGEventGetIntegerValueField(event, (CGEventField)87);
  int64_t f42 = CGEventGetIntegerValueField(event, kCGEventSourceUserData);
  int64_t f45 = CGEventGetIntegerValueField(event, kCGEventTargetUnixProcessID);

  /* Emergency shortcut: Control + Option + Command + Escape (keyCode 53) */
  if (atomic_load(&g_emergency_shortcut_enabled) && type == kCGEventKeyDown) {
    int64_t keycode = CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode);
    CGEventFlags flags = CGEventGetFlags(event);
    bool has_combo = (flags & kCGEventFlagMaskControl) && (flags & kCGEventFlagMaskAlternate) && (flags & kCGEventFlagMaskCommand);
    if (keycode == 53 && has_combo) {
      atomic_store(&g_stop_flag, true);
      atomic_fetch_add(&g_revocation_seq, 1);
      atomic_store(&g_last_revocation_latency_ns, assist_monotonic_ns() - event_start_ns);
      return event;
    }
  }

  char source_path[ASSIST_PATH_MAX];
  source_path[0] = '\0';
  if (f41 > 0) {
    proc_pidpath((int32_t)f41, source_path, sizeof(source_path));
  }

  int32_t target_pid = atomic_load(&g_target_pid);
  int32_t front_pid = frontmost_app_pid_fast();
  int32_t hit_pid = -1;
  if (type == kCGEventLeftMouseDown || type == kCGEventRightMouseDown || type == kCGEventScrollWheel) {
    hit_pid = hit_test_window_pid(CGEventGetLocation(event));
  }

  AssistInputDecision decision = assist_classify_input_event(
    (int64_t)type,
    f41,
    f87,
    f42,
    f45,
    false,
    source_path,
    ASSIST_CONTROL_NONE,
    target_pid,
    front_pid,
    hit_pid
  );

  if (decision == ASSIST_INPUT_TARGET_INTERFERENCE) {
    uint64_t now = assist_monotonic_ns();
    atomic_store(&g_last_target_input_ns, now);
    atomic_store(&g_paused_flag, true);
    atomic_fetch_add(&g_revocation_seq, 1);
    atomic_store(&g_last_revocation_latency_ns, now - event_start_ns);
  }

  return event;
}

static void *observer_thread_main(void *arg) {
  (void)arg;
  CGEventMask mask = CGEventMaskBit(kCGEventKeyDown)
    | CGEventMaskBit(kCGEventKeyUp)
    | CGEventMaskBit(kCGEventFlagsChanged)
    | CGEventMaskBit(kCGEventLeftMouseDown)
    | CGEventMaskBit(kCGEventRightMouseDown)
    | CGEventMaskBit(kCGEventScrollWheel)
    | CGEventMaskBit(kCGEventMouseMoved);

  CFMachPortRef tap = CGEventTapCreate(
    kCGHIDEventTap,
    kCGHeadInsertEventTap,
    kCGEventTapOptionListenOnly,
    mask,
    event_tap_callback,
    NULL
  );

  pthread_mutex_lock(&g_observer_lock);
  if (tap == NULL) {
    atomic_store(&g_tap_healthy, false);
    g_observer_running = false;
    pthread_mutex_unlock(&g_observer_lock);
    return NULL;
  }
  g_event_tap = tap;
  g_observer_runloop = CFRunLoopGetCurrent();
  CFRetain(g_observer_runloop);
  CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0);
  CFRunLoopAddSource(g_observer_runloop, source, kCFRunLoopCommonModes);
  CGEventTapEnable(tap, true);
  atomic_store(&g_tap_healthy, true);
  pthread_mutex_unlock(&g_observer_lock);

  CFRunLoopRun();

  CFRunLoopRemoveSource(g_observer_runloop, source, kCFRunLoopCommonModes);
  CFRelease(source);
  CFMachPortInvalidate(tap);
  CFRelease(tap);

  pthread_mutex_lock(&g_observer_lock);
  g_event_tap = NULL;
  if (g_observer_runloop != NULL) {
    CFRelease(g_observer_runloop);
    g_observer_runloop = NULL;
  }
  atomic_store(&g_tap_healthy, false);
  g_observer_running = false;
  pthread_mutex_unlock(&g_observer_lock);
  return NULL;
}

bool assist_observer_start(int32_t target_app_pid, bool enable_emergency_shortcut) {
  pthread_mutex_lock(&g_observer_lock);
  atomic_store(&g_target_pid, target_app_pid);
  atomic_store(&g_emergency_shortcut_enabled, enable_emergency_shortcut);
  atomic_store(&g_stop_flag, false);
  atomic_store(&g_paused_flag, false);
  atomic_store(&g_ownership_lost_flag, false);
  if (g_observer_running) {
    pthread_mutex_unlock(&g_observer_lock);
    return atomic_load(&g_tap_healthy);
  }
  g_observer_running = true;
  if (pthread_create(&g_observer_thread, NULL, observer_thread_main, NULL) != 0) {
    g_observer_running = false;
    pthread_mutex_unlock(&g_observer_lock);
    return false;
  }
  pthread_mutex_unlock(&g_observer_lock);

  /* Brief wait for tap initialization. */
  for (int i = 0; i < 40; i++) {
    if (atomic_load(&g_tap_healthy)) return true;
    pthread_mutex_lock(&g_observer_lock);
    bool still_running = g_observer_running;
    pthread_mutex_unlock(&g_observer_lock);
    if (!still_running) return false;
    usleep(5000);
  }
  return atomic_load(&g_tap_healthy);
}

void assist_observer_stop(void) {
  pthread_mutex_lock(&g_observer_lock);
  bool running = g_observer_running;
  CFRunLoopRef rl = g_observer_runloop;
  if (rl != NULL) CFRunLoopStop(rl);
  pthread_mutex_unlock(&g_observer_lock);
  if (running) {
    pthread_join(g_observer_thread, NULL);
  }
}

void assist_observer_trigger_stop(void) {
  uint64_t t0 = assist_monotonic_ns();
  atomic_store(&g_stop_flag, true);
  atomic_fetch_add(&g_revocation_seq, 1);
  atomic_store(&g_last_revocation_latency_ns, assist_monotonic_ns() - t0);
}

void assist_observer_trigger_takeover(void) {
  uint64_t t0 = assist_monotonic_ns();
  atomic_store(&g_paused_flag, true);
  atomic_fetch_add(&g_revocation_seq, 1);
  atomic_store(&g_last_revocation_latency_ns, assist_monotonic_ns() - t0);
}

bool assist_observer_resume(void) {
  /* Termination permanently overrides pause: cannot resume after Stop, ownership loss, or when not paused. */
  if (atomic_load(&g_stop_flag) || atomic_load(&g_ownership_lost_flag) || !atomic_load(&g_paused_flag)) {
    return false;
  }
  atomic_store(&g_paused_flag, false);
  atomic_fetch_add(&g_revocation_seq, 1);
  return true;
}

void assist_observer_trigger_ownership_loss(void) {
  uint64_t t0 = assist_monotonic_ns();
  atomic_store(&g_ownership_lost_flag, true);
  atomic_store(&g_stop_flag, true);
  atomic_fetch_add(&g_revocation_seq, 1);
  atomic_store(&g_last_revocation_latency_ns, assist_monotonic_ns() - t0);
}

void assist_observer_snapshot(AssistObserverSnapshot *out_snapshot) {
  if (out_snapshot == NULL) return;
  out_snapshot->revocation_seq = atomic_load(&g_revocation_seq);
  out_snapshot->stop_flag = atomic_load(&g_stop_flag);
  out_snapshot->paused_flag = atomic_load(&g_paused_flag);
  out_snapshot->ownership_lost_flag = atomic_load(&g_ownership_lost_flag);
  out_snapshot->tap_healthy = atomic_load(&g_tap_healthy);
  out_snapshot->last_target_input_ns = atomic_load(&g_last_target_input_ns);
  out_snapshot->last_revocation_latency_ns = atomic_load(&g_last_revocation_latency_ns);
}

static char *json_object_to_cstr(id obj) {
  NSError *err = nil;
  NSData *data = [NSJSONSerialization dataWithJSONObject:obj options:NSJSONWritingSortedKeys error:&err];
  if (data == nil || err != nil) return NULL;
  char *out = (char *)malloc(data.length + 1);
  if (out == NULL) return NULL;
  memcpy(out, data.bytes, data.length);
  out[data.length] = '\0';
  return out;
}

bool assist_probe_ancestor_ax_liveness(
  int32_t target_pid,
  uint64_t expected_start_sec,
  uint64_t expected_start_usec,
  const char *expected_path,
  int32_t timeout_ms
) {
  if (target_pid <= 1 || timeout_ms <= 0 || !AXIsProcessTrusted()) {
    return false;
  }
  AssistProcessInfo info;
  if (!assist_get_process_info(target_pid, &info)) {
    return false;
  }
  if (expected_start_sec > 0 && (info.start_sec != expected_start_sec || info.start_usec != expected_start_usec)) {
    return false;
  }
  if (expected_path != NULL && expected_path[0] != '\0' && strcmp(info.path, expected_path) != 0) {
    return false;
  }
  @autoreleasepool {
    /* Fresh non-cached AXUIElement application handle; non-content-bearing kAXRoleAttribute round-trip only. */
    AXUIElementRef app = AXUIElementCreateApplication(target_pid);
    if (app == NULL) return false;
    AXUIElementSetMessagingTimeout(app, (float)timeout_ms / 1000.0f);
    CFTypeRef role_ref = NULL;
    AXError err = AXUIElementCopyAttributeValue(app, kAXRoleAttribute, &role_ref);
    bool alive = false;
    if (err == kAXErrorSuccess && role_ref != NULL) {
      if (CFGetTypeID(role_ref) == CFStringGetTypeID()) {
        NSString *role = (__bridge NSString *)role_ref;
        alive = [role isEqualToString:@"AXApplication"];
      }
      CFRelease(role_ref);
    }
    CFRelease(app);
    return alive;
  }
}

char *assist_list_windows_json(int32_t filter_pid) {
  @autoreleasepool {
    CFArrayRef list = CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
      kCGNullWindowID
    );
    NSMutableArray *result = [NSMutableArray array];
    if (list != NULL) {
      CFIndex count = CFArrayGetCount(list);
      for (CFIndex i = 0; i < count; i++) {
        NSDictionary *info = (__bridge NSDictionary *)CFArrayGetValueAtIndex(list, i);
        NSNumber *owner_pid = info[(__bridge NSString *)kCGWindowOwnerPID];
        NSNumber *layer = info[(__bridge NSString *)kCGWindowLayer];
        if (owner_pid == nil || (layer != nil && layer.intValue != 0)) continue;
        if (filter_pid > 0 && owner_pid.intValue != filter_pid) continue;

        NSNumber *win_id = info[(__bridge NSString *)kCGWindowNumber];
        NSString *owner_name = info[(__bridge NSString *)kCGWindowOwnerName] ?: @"";
        NSString *title = info[(__bridge NSString *)kCGWindowName] ?: @"";
        NSDictionary *bounds_dict = info[(__bridge NSString *)kCGWindowBounds];
        CGRect bounds = CGRectZero;
        if (bounds_dict != nil) {
          CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds_dict, &bounds);
        }

        NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:owner_pid.intValue];
        NSString *bundle_id = app.bundleIdentifier ?: @"";

        [result addObject:@{
          @"windowId": win_id ?: @0,
          @"pid": owner_pid,
          @"appName": owner_name,
          @"bundleId": bundle_id,
          @"title": title,
          @"order": @(i),
          @"bounds": @{
            @"x": @(bounds.origin.x),
            @"y": @(bounds.origin.y),
            @"width": @(bounds.size.width),
            @"height": @(bounds.size.height),
          },
        }];
      }
      CFRelease(list);
    }
    return json_object_to_cstr(@{ @"windows": result });
  }
}

static NSString *ax_copy_string_strict(AXUIElementRef el, CFStringRef attr, AXError *out_err) {
  CFTypeRef val = NULL;
  AXError err = AXUIElementCopyAttributeValue(el, attr, &val);
  if (out_err != NULL) *out_err = err;
  if (err != kAXErrorSuccess || val == NULL) return nil;
  NSString *out = nil;
  if (CFGetTypeID(val) == CFStringGetTypeID()) {
    out = [(__bridge NSString *)val copy];
  } else if (out_err != NULL) {
    *out_err = kAXErrorIllegalArgument;
  }
  CFRelease(val);
  return out;
}

static NSString *ax_copy_string(AXUIElementRef el, CFStringRef attr) {
  return ax_copy_string_strict(el, attr, NULL);
}

static bool ax_copy_bool_strict(AXUIElementRef el, CFStringRef attr, bool *out_val) {
  CFTypeRef val = NULL;
  if (AXUIElementCopyAttributeValue(el, attr, &val) != kAXErrorSuccess || val == NULL) return false;
  bool ok = false;
  if (CFGetTypeID(val) == CFBooleanGetTypeID()) {
    if (out_val != NULL) *out_val = CFBooleanGetValue((CFBooleanRef)val) ? true : false;
    ok = true;
  } else if (CFGetTypeID(val) == CFNumberGetTypeID()) {
    int n = 0;
    CFNumberGetValue((CFNumberRef)val, kCFNumberIntType, &n);
    if (out_val != NULL) *out_val = (n != 0);
    ok = true;
  }
  CFRelease(val);
  return ok;
}

static bool ax_copy_bool(AXUIElementRef el, CFStringRef attr, bool fallback) {
  bool val = fallback;
  return ax_copy_bool_strict(el, attr, &val) ? val : fallback;
}

static CGRect ax_copy_frame(AXUIElementRef el) {
  CGPoint pos = CGPointZero;
  CGSize sz = CGSizeZero;
  CFTypeRef pos_val = NULL;
  CFTypeRef sz_val = NULL;
  if (AXUIElementCopyAttributeValue(el, kAXPositionAttribute, &pos_val) == kAXErrorSuccess && pos_val != NULL) {
    if (CFGetTypeID(pos_val) == AXValueGetTypeID()) {
      AXValueGetValue((AXValueRef)pos_val, kAXValueCGPointType, &pos);
    }
    CFRelease(pos_val);
  }
  if (AXUIElementCopyAttributeValue(el, kAXSizeAttribute, &sz_val) == kAXErrorSuccess && sz_val != NULL) {
    if (CFGetTypeID(sz_val) == AXValueGetTypeID()) {
      AXValueGetValue((AXValueRef)sz_val, kAXValueCGSizeType, &sz);
    }
    CFRelease(sz_val);
  }
  return CGRectMake(pos.x, pos.y, sz.width, sz.height);
}

static bool is_secure_control(NSString *role, NSString *subrole, NSString *identifier) {
  if ([role isEqualToString:@"AXSecureTextField"]) return true;
  if (subrole != nil && ([subrole rangeOfString:@"Secure" options:NSCaseInsensitiveSearch].location != NSNotFound
                         || [subrole rangeOfString:@"Password" options:NSCaseInsensitiveSearch].location != NSNotFound)) {
    return true;
  }
  if (identifier != nil && ([identifier rangeOfString:@"password" options:NSCaseInsensitiveSearch].location != NSNotFound
                            || [identifier rangeOfString:@"secret" options:NSCaseInsensitiveSearch].location != NSNotFound
                            || [identifier rangeOfString:@"token" options:NSCaseInsensitiveSearch].location != NSNotFound)) {
    return true;
  }
  return false;
}

static bool is_dynamic_or_reflected_static_text(NSString *identifier, NSString *role, NSString *subrole) {
  if (![role isEqualToString:@"AXStaticText"]) return false;
  if (subrole != nil && [subrole rangeOfString:@"Status" options:NSCaseInsensitiveSearch].location != NSNotFound) {
    return true;
  }
  if (identifier != nil && ([identifier rangeOfString:@"status" options:NSCaseInsensitiveSearch].location != NSNotFound
                            || [identifier rangeOfString:@"applied" options:NSCaseInsensitiveSearch].location != NSNotFound
                            || [identifier rangeOfString:@"reflected" options:NSCaseInsensitiveSearch].location != NSNotFound
                            || [identifier rangeOfString:@"preview" options:NSCaseInsensitiveSearch].location != NSNotFound
                            || [identifier rangeOfString:@"dynamic" options:NSCaseInsensitiveSearch].location != NSNotFound)) {
    return true;
  }
  return false;
}

static bool is_supported_editable_role(NSString *role) {
  return [role isEqualToString:@"AXTextField"] || [role isEqualToString:@"AXTextArea"];
}

static bool is_supported_interactive_role(NSString *role) {
  return is_supported_editable_role(role)
    || [role isEqualToString:@"AXButton"]
    || [role isEqualToString:@"AXCheckBox"]
    || [role isEqualToString:@"AXRadioButton"]
    || [role isEqualToString:@"AXPopUpButton"];
}

static void collect_controls_recursive(
  AXUIElementRef element,
  int window_index,
  int depth,
  int max_nodes,
  NSMutableArray *controls,
  NSMutableArray *mask_rects,
  uint64_t *out_secure_reads_attempted
) {
  if (element == NULL || depth > 16 || (int)controls.count >= max_nodes) return;

  /* Classification-first: inspect role, subrole, identifier BEFORE touching any value-bearing attribute. */
  NSString *role = ax_copy_string(element, kAXRoleAttribute) ?: @"";
  NSString *subrole = ax_copy_string(element, kAXSubroleAttribute) ?: @"";
  NSString *identifier = ax_copy_string(element, kAXIdentifierAttribute) ?: @"";

  if (is_secure_control(role, subrole, identifier)) {
    /* ZERO reads of kAXValueAttribute on secure controls! Record mask rect only. */
    CGRect frame = ax_copy_frame(element);
    if (frame.size.width > 0 && frame.size.height > 0) {
      [mask_rects addObject:@{
        @"reason": @"secure_field",
        @"x": @(frame.origin.x),
        @"y": @(frame.origin.y),
        @"width": @(frame.size.width),
        @"height": @(frame.size.height),
      }];
    }
    (void)out_secure_reads_attempted;
    return;
  }

  if (is_dynamic_or_reflected_static_text(identifier, role, subrole)) {
    /* Exclude dynamic/reflected/historical value-bearing status labels from summaries and mask their bounds. */
    CGRect frame = ax_copy_frame(element);
    if (frame.size.width > 0 && frame.size.height > 0) {
      [mask_rects addObject:@{
        @"reason": @"reflected_or_dynamic_text",
        @"x": @(frame.origin.x),
        @"y": @(frame.origin.y),
        @"width": @(frame.size.width),
        @"height": @(frame.size.height),
      }];
    }
    return;
  }

  if (atomic_load(&g_stop_flag) || atomic_load(&g_ownership_lost_flag) || atomic_load(&g_paused_flag)) {
    return;
  }
  if (is_supported_interactive_role(role)) {
    bool enabled = ax_copy_bool(element, kAXEnabledAttribute, true);
    bool focused = ax_copy_bool(element, kAXFocusedAttribute, false);
    CGRect frame = ax_copy_frame(element);
    bool editable = is_supported_editable_role(role);

    /* Prefer independently trustworthy static label sources: title UI element, or title only for non-editable controls. */
    NSString *static_label = nil;
    CFTypeRef title_ui_ref = NULL;
    if (AXUIElementCopyAttributeValue(element, kAXTitleUIElementAttribute, &title_ui_ref) == kAXErrorSuccess && title_ui_ref != NULL) {
      if (CFGetTypeID(title_ui_ref) == AXUIElementGetTypeID()) {
        AXUIElementRef label_el = (AXUIElementRef)title_ui_ref;
        NSString *lbl_role = ax_copy_string(label_el, kAXRoleAttribute) ?: @"";
        NSString *lbl_id = ax_copy_string(label_el, kAXIdentifierAttribute) ?: @"";
        NSString *lbl_sub = ax_copy_string(label_el, kAXSubroleAttribute) ?: @"";
        if ([lbl_role isEqualToString:@"AXStaticText"] && !is_dynamic_or_reflected_static_text(lbl_id, lbl_role, lbl_sub)) {
          static_label = ax_copy_string(label_el, kAXValueAttribute);
        }
      }
      CFRelease(title_ui_ref);
    }
    if (!editable && (static_label == nil || static_label.length == 0)) {
      static_label = ax_copy_string(element, kAXTitleAttribute);
    }
    /* Never fall back to untrusted kAXDescriptionAttribute or editable kAXTitleAttribute (may carry dynamic/historical user data). */

    bool is_empty = true;
    char value_sha[65] = {0};

    if (editable) {
      if (atomic_load(&g_stop_flag) || atomic_load(&g_ownership_lost_flag) || atomic_load(&g_paused_flag)) {
        return;
      }
      /* Read value ONLY locally on non-secure editable controls; verify role is still non-secure. */
      if (is_secure_control(role, subrole, identifier)) {
        if (out_secure_reads_attempted != NULL) (*out_secure_reads_attempted)++;
        return;
      }
      AXError val_err = kAXErrorSuccess;
      NSString *val = ax_copy_string_strict(element, kAXValueAttribute, &val_err);
      if (val_err == kAXErrorSuccess && val != nil) {
        is_empty = (val.length == 0);
        sha256_hex_nsstring(val, value_sha, sizeof(value_sha));
      } else {
        /* Fail closed on unreadable value: mark non-empty with empty digest so CAS refuses blind edits. */
        is_empty = false;
        value_sha[0] = '\0';
      }
      if (frame.size.width > 0 && frame.size.height > 0) {
        [mask_rects addObject:@{
          @"reason": @"editable_field",
          @"x": @(frame.origin.x),
          @"y": @(frame.origin.y),
          @"width": @(frame.size.width),
          @"height": @(frame.size.height),
        }];
      }
    }

    NSMutableDictionary *entry = [NSMutableDictionary dictionaryWithDictionary:@{
      @"windowIndex": @(window_index),
      @"role": role,
      @"identifier": identifier,
      @"staticLabel": static_label ?: @"",
      @"enabled": enabled ? @YES : @NO,
      @"focused": focused ? @YES : @NO,
      @"editable": editable ? @YES : @NO,
      @"isEmpty": is_empty ? @YES : @NO,
      @"bounds": @{
        @"x": @(frame.origin.x),
        @"y": @(frame.origin.y),
        @"width": @(frame.size.width),
        @"height": @(frame.size.height),
      },
    }];
    if (editable) {
      entry[@"localValueSha256"] = [NSString stringWithUTF8String:value_sha];
    }
    [controls addObject:entry];
  }

  CFTypeRef children_ref = NULL;
  if (AXUIElementCopyAttributeValue(element, kAXChildrenAttribute, &children_ref) == kAXErrorSuccess && children_ref != NULL) {
    if (CFGetTypeID(children_ref) == CFArrayGetTypeID()) {
      CFArrayRef arr = (CFArrayRef)children_ref;
      CFIndex cnt = CFArrayGetCount(arr);
      for (CFIndex i = 0; i < cnt && (int)controls.count < max_nodes; i++) {
        if (atomic_load(&g_stop_flag) || atomic_load(&g_ownership_lost_flag) || atomic_load(&g_paused_flag)) {
          break;
        }
        AXUIElementRef child = (AXUIElementRef)CFArrayGetValueAtIndex(arr, i);
        collect_controls_recursive(child, window_index, depth + 1, max_nodes, controls, mask_rects, out_secure_reads_attempted);
      }
    }
    CFRelease(children_ref);
  }
}

char *assist_collect_app_controls_json(
  int32_t target_pid,
  int32_t ax_timeout_ms,
  int32_t max_nodes,
  uint64_t *out_secure_reads_attempted
) {
  if (out_secure_reads_attempted != NULL) *out_secure_reads_attempted = 0;
  @autoreleasepool {
    if (atomic_load(&g_stop_flag) || atomic_load(&g_ownership_lost_flag) || atomic_load(&g_paused_flag)) {
      return json_object_to_cstr(@{
        @"ok": @NO,
        @"error": @"revoked_during_observation",
        @"windows": @[],
      });
    }
    if (target_pid <= 0 || !AXIsProcessTrusted()) {
      return json_object_to_cstr(@{
        @"ok": @NO,
        @"error": @"accessibility_denied_or_invalid_pid",
        @"windows": @[],
      });
    }

    AXUIElementRef app = AXUIElementCreateApplication(target_pid);
    AXUIElementSetMessagingTimeout(app, (float)ax_timeout_ms / 1000.0f);

    CFTypeRef windows_ref = NULL;
    AXError err = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute, &windows_ref);
    NSMutableArray *windows_out = [NSMutableArray array];

    if (err == kAXErrorSuccess && windows_ref != NULL && CFGetTypeID(windows_ref) == CFArrayGetTypeID()) {
      CFArrayRef win_arr = (CFArrayRef)windows_ref;
      CFIndex win_count = CFArrayGetCount(win_arr);
      for (CFIndex w = 0; w < win_count; w++) {
        if (atomic_load(&g_stop_flag) || atomic_load(&g_ownership_lost_flag) || atomic_load(&g_paused_flag)) {
          break;
        }
        AXUIElementRef win = (AXUIElementRef)CFArrayGetValueAtIndex(win_arr, w);
        /* Classification-first window filter: exclude non-standard, minimized, or hidden windows BEFORE traversing children. */
        NSString *win_subrole = ax_copy_string(win, kAXSubroleAttribute) ?: @"";
        if (win_subrole.length > 0 && ![win_subrole isEqualToString:@"AXStandardWindow"]) {
          continue;
        }
        bool minimized = false;
        if (ax_copy_bool_strict(win, kAXMinimizedAttribute, &minimized) && minimized) {
          continue;
        }
        NSString *title = ax_copy_string(win, kAXTitleAttribute) ?: @"";
        NSString *doc = ax_copy_string(win, kAXDocumentAttribute) ?: @"";
        CGRect frame = ax_copy_frame(win);
        if (frame.size.width <= 0 || frame.size.height <= 0) {
          continue;
        }
        NSMutableArray *controls = [NSMutableArray array];
        NSMutableArray *mask_rects = [NSMutableArray array];
        collect_controls_recursive(win, (int)w, 0, max_nodes, controls, mask_rects, out_secure_reads_attempted);
        if (atomic_load(&g_stop_flag) || atomic_load(&g_ownership_lost_flag) || atomic_load(&g_paused_flag)) {
          break;
        }
        [windows_out addObject:@{
          @"windowIndex": @(w),
          @"title": title,
          @"document": doc,
          @"bounds": @{
            @"x": @(frame.origin.x),
            @"y": @(frame.origin.y),
            @"width": @(frame.size.width),
            @"height": @(frame.size.height),
          },
          @"controls": controls,
          @"maskRects": mask_rects,
        }];
      }
      CFRelease(windows_ref);
    }

    CFRelease(app);
    if (atomic_load(&g_stop_flag) || atomic_load(&g_ownership_lost_flag) || atomic_load(&g_paused_flag)) {
      return json_object_to_cstr(@{
        @"ok": @NO,
        @"error": @"revoked_during_observation",
        @"windows": @[],
      });
    }
    uint64_t measured_secure_reads = out_secure_reads_attempted != NULL ? *out_secure_reads_attempted : 0;
    return json_object_to_cstr(@{
      @"ok": (err == kAXErrorSuccess) ? @YES : @NO,
      @"pid": @(target_pid),
      @"secureReadsAttempted": @(measured_secure_reads),
      @"windows": windows_out,
    });
  }
}

static void find_unique_matching_editable_control(
  AXUIElementRef element,
  int depth,
  NSString *target_id,
  NSString *target_title,
  int *match_count,
  AXUIElementRef *out_match
) {
  if (element == NULL || depth > 16) return;
  NSString *role = ax_copy_string(element, kAXRoleAttribute) ?: @"";
  NSString *subrole = ax_copy_string(element, kAXSubroleAttribute) ?: @"";
  NSString *identifier = ax_copy_string(element, kAXIdentifierAttribute) ?: @"";
  if (is_secure_control(role, subrole, identifier)) return;

  if (is_supported_editable_role(role)) {
    bool id_match = (target_id.length > 0 && [identifier isEqualToString:target_id]);
    NSString *title = ax_copy_string(element, kAXTitleAttribute) ?: @"";
    bool title_match = (target_id.length == 0 && target_title.length > 0 && [title isEqualToString:target_title]);
    if (id_match || title_match) {
      (*match_count)++;
      if (*match_count == 1 && out_match != NULL) {
        CFRetain(element);
        *out_match = element;
      }
    }
  }

  CFTypeRef children_ref = NULL;
  if (AXUIElementCopyAttributeValue(element, kAXChildrenAttribute, &children_ref) == kAXErrorSuccess && children_ref != NULL) {
    if (CFGetTypeID(children_ref) == CFArrayGetTypeID()) {
      CFArrayRef arr = (CFArrayRef)children_ref;
      CFIndex cnt = CFArrayGetCount(arr);
      for (CFIndex i = 0; i < cnt; i++) {
        AXUIElementRef child = (AXUIElementRef)CFArrayGetValueAtIndex(arr, i);
        find_unique_matching_editable_control(child, depth + 1, target_id, target_title, match_count, out_match);
      }
    }
    CFRelease(children_ref);
  }
}

static AXUIElementRef resolve_exact_window(
  CFArrayRef win_arr,
  int32_t window_index,
  const char *expected_window_title,
  const char *expected_document,
  char *out_err,
  size_t out_err_len
) {
  CFIndex count = CFArrayGetCount(win_arr);
  if (window_index < 0 || window_index >= (int32_t)count) {
    snprintf(out_err, out_err_len, "target window index out of range");
    return NULL;
  }
  AXUIElementRef candidate = (AXUIElementRef)CFArrayGetValueAtIndex(win_arr, window_index);
  NSString *exp_title = expected_window_title ? [NSString stringWithUTF8String:expected_window_title] : @"";
  NSString *exp_doc = expected_document ? [NSString stringWithUTF8String:expected_document] : @"";

  if (exp_title.length == 0 && exp_doc.length == 0) {
    snprintf(out_err, out_err_len, "missing expected window title or document identity");
    return NULL;
  }

  NSString *actual_title = ax_copy_string(candidate, kAXTitleAttribute) ?: @"";
  NSString *actual_doc = ax_copy_string(candidate, kAXDocumentAttribute) ?: @"";
  if (exp_title.length > 0 && ![actual_title isEqualToString:exp_title]) {
    snprintf(out_err, out_err_len, "window identity/order changed (title mismatch)");
    return NULL;
  }
  if ((actual_doc.length > 0 || exp_doc.length > 0) && ![actual_doc isEqualToString:exp_doc]) {
    snprintf(out_err, out_err_len, "window identity/order changed (document mismatch)");
    return NULL;
  }
  CFRetain(candidate);
  return candidate;
}

static bool is_revoked(uint64_t expected_revocation_seq) {
  return expected_revocation_seq == 0
    || atomic_load(&g_stop_flag)
    || atomic_load(&g_paused_flag)
    || atomic_load(&g_ownership_lost_flag)
    || atomic_load(&g_revocation_seq) != expected_revocation_seq;
}

AssistEditOutcome assist_execute_background_edit(
  int32_t target_pid,
  const char *control_identifier,
  const char *control_title,
  int32_t window_index,
  const char *expected_window_title,
  const char *expected_document,
  const char *expected_prev_sha256,
  const char *new_value,
  uint64_t expected_revocation_seq,
  uint64_t ownership_deadline_ns,
  bool require_observer_healthy,
  int32_t input_quiet_ms,
  int32_t ax_timeout_ms,
  int32_t readback_timeout_ms,
  char *out_detail,
  size_t out_detail_len
) {
  bool expected_false = false;
  if (!atomic_compare_exchange_strong(&g_edit_in_flight, &expected_false, true)) {
    snprintf(out_detail, out_detail_len, "another edit is already in flight");
    return ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
  }

  AssistEditOutcome outcome = ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
  @autoreleasepool {
    if (is_revoked(expected_revocation_seq)
        || (ownership_deadline_ns > 0 && assist_monotonic_ns() >= ownership_deadline_ns)) {
      if (ownership_deadline_ns > 0 && assist_monotonic_ns() >= ownership_deadline_ns) {
        assist_observer_trigger_ownership_loss();
      }
      snprintf(out_detail, out_detail_len, "revoked, paused, or ownership deadline expired before submission");
      outcome = ASSIST_EDIT_REFUSED_REVOKED;
      goto cleanup;
    }

    if (require_observer_healthy && !atomic_load(&g_tap_healthy)) {
      snprintf(out_detail, out_detail_len, "input observer unhealthy; refusing background edit");
      outcome = ASSIST_EDIT_REFUSED_REVOKED;
      goto cleanup;
    }

    if (expected_prev_sha256 == NULL || expected_prev_sha256[0] == '\0') {
      snprintf(out_detail, out_detail_len, "missing expected_prev_sha256 digest");
      outcome = ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    uint64_t last_input = atomic_load(&g_last_target_input_ns);
    if (last_input > 0 && input_quiet_ms > 0) {
      uint64_t elapsed_ns = assist_monotonic_ns() - last_input;
      if (elapsed_ns < (uint64_t)input_quiet_ms * 1000000ULL) {
        snprintf(out_detail, out_detail_len, "target app input arrived within inputQuietMs");
        outcome = ASSIST_EDIT_REFUSED_QUIET_PERIOD;
        goto cleanup;
      }
    }

    if (!AXIsProcessTrusted() || target_pid <= 0 || new_value == NULL) {
      snprintf(out_detail, out_detail_len, "accessibility unavailable or invalid arguments");
      outcome = ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    AXUIElementRef app = AXUIElementCreateApplication(target_pid);
    AXUIElementSetMessagingTimeout(app, (float)ax_timeout_ms / 1000.0f);

    CFTypeRef windows_ref = NULL;
    AXError err = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute, &windows_ref);
    if (err != kAXErrorSuccess || windows_ref == NULL || CFGetTypeID(windows_ref) != CFArrayGetTypeID()) {
      if (windows_ref != NULL) CFRelease(windows_ref);
      CFRelease(app);
      snprintf(out_detail, out_detail_len, "failed to access target app windows (AXError %d)", (int)err);
      outcome = ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    CFArrayRef win_arr = (CFArrayRef)windows_ref;
    AXUIElementRef win = resolve_exact_window(win_arr, window_index, expected_window_title, expected_document, out_detail, out_detail_len);
    CFRelease(windows_ref);
    if (win == NULL) {
      CFRelease(app);
      outcome = ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    NSString *cid = control_identifier ? [NSString stringWithUTF8String:control_identifier] : @"";
    NSString *ctitle = control_title ? [NSString stringWithUTF8String:control_title] : @"";
    int match_count = 0;
    AXUIElementRef control = NULL;
    find_unique_matching_editable_control(win, 0, cid, ctitle, &match_count, &control);
    CFRelease(win);
    if (match_count != 1 || control == NULL) {
      if (control != NULL) CFRelease(control);
      CFRelease(app);
      snprintf(out_detail, out_detail_len, match_count > 1 ? "ambiguous duplicate control identifier" : "target control not found or excluded");
      outcome = ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    AXUIElementSetMessagingTimeout(control, (float)ax_timeout_ms / 1000.0f);

    /* Fail closed on kAXFocusedAttribute read error: unknown focus is treated as focused/unsafe! */
    bool is_focused = true;
    if (!ax_copy_bool_strict(control, kAXFocusedAttribute, &is_focused) || is_focused) {
      CFRelease(control);
      CFRelease(app);
      snprintf(out_detail, out_detail_len, "Finish editing this field, then select Resume");
      outcome = ASSIST_EDIT_REFUSED_FOCUSED;
      goto cleanup;
    }

    /* Fail closed on kAXValueAttribute read error: NEVER treat AX error as empty string! */
    AXError pre_val_err = kAXErrorSuccess;
    NSString *current_val = ax_copy_string_strict(control, kAXValueAttribute, &pre_val_err);
    if (pre_val_err != kAXErrorSuccess || current_val == nil) {
      CFRelease(control);
      CFRelease(app);
      snprintf(out_detail, out_detail_len, "failed to read current field value before submission (AXError %d)", (int)pre_val_err);
      outcome = ASSIST_EDIT_AX_ERROR;
      goto cleanup;
    }

    char current_sha[65] = {0};
    sha256_hex_nsstring(current_val, current_sha, sizeof(current_sha));
    if (strcmp(current_sha, expected_prev_sha256) != 0) {
      CFRelease(control);
      CFRelease(app);
      snprintf(out_detail, out_detail_len, "field value changed before submission");
      outcome = ASSIST_EDIT_REFUSED_VALUE_CHANGED;
      goto cleanup;
    }

    if (is_revoked(expected_revocation_seq)
        || (require_observer_healthy && !atomic_load(&g_tap_healthy))
        || (ownership_deadline_ns > 0 && assist_monotonic_ns() >= ownership_deadline_ns)) {
      if (ownership_deadline_ns > 0 && assist_monotonic_ns() >= ownership_deadline_ns) {
        assist_observer_trigger_ownership_loss();
      }
      CFRelease(control);
      CFRelease(app);
      snprintf(out_detail, out_detail_len, "revoked or ownership deadline expired at atomic submission point");
      outcome = ASSIST_EDIT_REFUSED_REVOKED;
      goto cleanup;
    }

    /* Absolute monotonic deadline covering submission + readback, clamped by ownership_deadline_ns! */
    uint64_t readback_deadline_ns = assist_monotonic_ns() + (uint64_t)(readback_timeout_ms > 0 ? readback_timeout_ms : 2000) * 1000000ULL;
    uint64_t deadline_ns = (ownership_deadline_ns > 0 && ownership_deadline_ns < readback_deadline_ns)
      ? ownership_deadline_ns
      : readback_deadline_ns;

    /* Atomic submission point: single non-activating AXUIElementSetAttributeValue call. */
    NSString *requested = [NSString stringWithUTF8String:new_value];
    AXError set_err = AXUIElementSetAttributeValue(control, kAXValueAttribute, (__bridge CFTypeRef)requested);
    if (set_err != kAXErrorSuccess) {
      CFRelease(control);
      CFRelease(app);
      snprintf(out_detail, out_detail_len, "AXUIElementSetAttributeValue failed (%d)", (int)set_err);
      outcome = ASSIST_EDIT_AX_ERROR;
      goto cleanup;
    }
    if (assist_monotonic_ns() > deadline_ns) {
      CFRelease(control);
      CFRelease(app);
      snprintf(out_detail, out_detail_len, "submission exceeded readback deadline");
      outcome = ASSIST_EDIT_READBACK_TIMEOUT;
      goto cleanup;
    }

    /* Verify readback strictly within absolute deadline_ns; abort immediately on post-submission revocation. */
    while (true) {
      if (is_revoked(expected_revocation_seq)) {
        snprintf(out_detail, out_detail_len, "revoked after submission during readback");
        outcome = ASSIST_EDIT_REVOKED_AFTER_SUBMISSION;
        break;
      }
      AXError rb_err = kAXErrorSuccess;
      NSString *readback = ax_copy_string_strict(control, kAXValueAttribute, &rb_err);
      if (assist_monotonic_ns() > deadline_ns) {
        snprintf(out_detail, out_detail_len, "readback exceeded absolute deadline");
        outcome = ASSIST_EDIT_READBACK_TIMEOUT;
        break;
      }
      if (rb_err == kAXErrorSuccess && readback != nil && [readback isEqualToString:requested]) {
        if (is_revoked(expected_revocation_seq)) {
          snprintf(out_detail, out_detail_len, "revoked concurrently with readback");
          outcome = ASSIST_EDIT_REVOKED_AFTER_SUBMISSION;
        } else {
          snprintf(out_detail, out_detail_len, "readback matched requested value");
          outcome = ASSIST_EDIT_VERIFIED;
        }
        break;
      }
      if (rb_err == kAXErrorSuccess && readback != nil && ![readback isEqualToString:current_val]) {
        snprintf(out_detail, out_detail_len, "readback saw unexpected intervening value");
        outcome = ASSIST_EDIT_READBACK_MISMATCH;
        break;
      }
      if (assist_monotonic_ns() >= deadline_ns) {
        snprintf(out_detail, out_detail_len, "readback timed out");
        outcome = ASSIST_EDIT_READBACK_TIMEOUT;
        break;
      }
      usleep(15000);
    }

    CFRelease(control);
    CFRelease(app);
  }

cleanup:
  atomic_store(&g_edit_in_flight, false);
  return outcome;
}

bool assist_recovery_read_field(
  int32_t target_pid,
  const char *control_identifier,
  const char *control_title,
  int32_t window_index,
  const char *expected_window_title,
  const char *expected_document,
  int32_t ax_timeout_ms,
  bool *out_is_empty,
  char *out_value_sha256,
  size_t out_sha_len,
  char *out_detail,
  size_t out_detail_len
) {
  @autoreleasepool {
    if (!AXIsProcessTrusted() || target_pid <= 0) {
      snprintf(out_detail, out_detail_len, "accessibility unavailable");
      return false;
    }
    AXUIElementRef app = AXUIElementCreateApplication(target_pid);
    AXUIElementSetMessagingTimeout(app, (float)ax_timeout_ms / 1000.0f);
    CFTypeRef windows_ref = NULL;
    AXError err = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute, &windows_ref);
    if (err != kAXErrorSuccess || windows_ref == NULL || CFGetTypeID(windows_ref) != CFArrayGetTypeID()) {
      if (windows_ref != NULL) CFRelease(windows_ref);
      CFRelease(app);
      snprintf(out_detail, out_detail_len, "target app windows unavailable");
      return false;
    }
    CFArrayRef win_arr = (CFArrayRef)windows_ref;
    AXUIElementRef win = resolve_exact_window(win_arr, window_index, expected_window_title, expected_document, out_detail, out_detail_len);
    CFRelease(windows_ref);
    if (win == NULL) {
      CFRelease(app);
      return false;
    }
    NSString *cid = control_identifier ? [NSString stringWithUTF8String:control_identifier] : @"";
    NSString *ctitle = control_title ? [NSString stringWithUTF8String:control_title] : @"";
    int match_count = 0;
    AXUIElementRef control = NULL;
    find_unique_matching_editable_control(win, 0, cid, ctitle, &match_count, &control);
    CFRelease(win);
    if (match_count != 1 || control == NULL) {
      if (control != NULL) CFRelease(control);
      CFRelease(app);
      snprintf(out_detail, out_detail_len, match_count > 1 ? "ambiguous duplicate target field" : "exact target field could not be re-identified");
      return false;
    }
    /* Fail closed on AX value read error: NEVER report isEmpty=true on AX failure! */
    AXError val_err = kAXErrorSuccess;
    NSString *val = ax_copy_string_strict(control, kAXValueAttribute, &val_err);
    if (val_err != kAXErrorSuccess || val == nil) {
      snprintf(out_detail, out_detail_len, "AX value read failed during recovery check (%d)", (int)val_err);
      CFRelease(control);
      CFRelease(app);
      return false;
    }
    if (out_is_empty != NULL) *out_is_empty = (val.length == 0);
    sha256_hex_nsstring(val, out_value_sha256, out_sha_len);
    snprintf(out_detail, out_detail_len, "local recovery read completed");
    CFRelease(control);
    CFRelease(app);
    return true;
  }
}
