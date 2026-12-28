#import "assist_core.h"

#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CommonCrypto/CommonDigest.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <ctype.h>
#import <errno.h>
#import <libproc.h>
#import <math.h>
#import <pthread.h>
#import <stdatomic.h>
#import <string.h>
#import <unistd.h>

extern AXError _AXUIElementGetWindow(AXUIElementRef element, CGWindowID *out) __attribute__((weak_import));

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
static _Atomic bool g_ptt_shortcut_enabled = false;
static _Atomic int32_t g_ptt_keycode = -1;
static _Atomic uint64_t g_ptt_modifier_mask = 0;
static _Atomic bool g_ptt_chord_tainted = false;
static _Atomic bool g_ptt_mod_active = false;
static _Atomic bool g_escape_cancel_armed = false;

static pthread_mutex_t g_state_lock = PTHREAD_MUTEX_INITIALIZER;
static uint64_t g_pause_origin_ns = 0;
static uint64_t g_pause_origin_seq = 0;
static uint32_t g_pause_origin_kind = ASSIST_PAUSE_ORIGIN_NONE;
static uint64_t g_stop_origin_ns = 0;
static uint64_t g_stop_origin_seq = 0;
static uint32_t g_stop_origin_kind = ASSIST_STOP_ORIGIN_NONE;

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
  if (control_kind == ASSIST_CONTROL_VOICE_CANCEL) {
    return ASSIST_INPUT_HELPER_CONTROL;
  }

  /* Rule 2: Grant / advance controls require fresh intentional input on the helper's own
     matching control with f41 == 0 and f87 != 0, rejecting AX-without-CGEvent and synthetic/unattributed input. */
  if (control_kind == ASSIST_CONTROL_START
      || control_kind == ASSIST_CONTROL_RESUME
      || control_kind == ASSIST_CONTROL_NEXT
      || control_kind == ASSIST_CONTROL_DISAMBIGUATE
      || control_kind == ASSIST_CONTROL_RECOVERY
      || control_kind == ASSIST_CONTROL_PTT) {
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

void assist_observer_set_ptt_shortcut(int32_t keycode, uint64_t required_cg_modifier_mask, bool enabled) {
  const uint64_t relevant_mods = (uint64_t)(
    kCGEventFlagMaskAlternate
    | kCGEventFlagMaskControl
    | kCGEventFlagMaskShift
    | kCGEventFlagMaskCommand
  );
  if (!enabled || keycode < 0 || (required_cg_modifier_mask & relevant_mods) == 0) {
    atomic_store(&g_ptt_shortcut_enabled, false);
    atomic_store(&g_ptt_keycode, -1);
    atomic_store(&g_ptt_modifier_mask, 0);
    atomic_store(&g_ptt_chord_tainted, false);
    atomic_store(&g_ptt_mod_active, false);
    return;
  }
  atomic_store(&g_ptt_keycode, keycode);
  atomic_store(&g_ptt_modifier_mask, required_cg_modifier_mask & relevant_mods);
  atomic_store(&g_ptt_chord_tainted, false);
  atomic_store(&g_ptt_mod_active, false);
  atomic_store(&g_ptt_shortcut_enabled, true);
}

void assist_observer_set_escape_cancel_armed(bool armed) {
  atomic_store(&g_escape_cancel_armed, armed);
}

bool assist_classify_hotkey_exemption(int64_t cg_event_type, int64_t keycode, uint64_t cg_flags) {
  const uint64_t relevant_mods = (uint64_t)(
    kCGEventFlagMaskAlternate
    | kCGEventFlagMaskControl
    | kCGEventFlagMaskShift
    | kCGEventFlagMaskCommand
  );
  uint64_t active_mods = cg_flags & relevant_mods;

  if (atomic_load(&g_escape_cancel_armed)
      && (cg_event_type == kCGEventKeyDown || cg_event_type == kCGEventKeyUp)
      && keycode == 53
      && active_mods == 0) {
    return true;
  }

  if (atomic_load(&g_ptt_shortcut_enabled)) {
    int32_t req_keycode = atomic_load(&g_ptt_keycode);
    uint64_t req_mods = atomic_load(&g_ptt_modifier_mask) & relevant_mods;
    if (cg_event_type == kCGEventKeyDown || cg_event_type == kCGEventKeyUp) {
      if (keycode == req_keycode && active_mods == req_mods) {
        atomic_store(&g_ptt_chord_tainted, false);
        return true;
      }
      atomic_store(&g_ptt_chord_tainted, true);
      return false;
    }
    if (cg_event_type == kCGEventFlagsChanged) {
      if (active_mods == 0) {
        bool was_tainted = atomic_exchange(&g_ptt_chord_tainted, false);
        bool was_ptt_mod = atomic_exchange(&g_ptt_mod_active, false);
        return !was_tainted && was_ptt_mod;
      }
      if (req_mods != 0 && (active_mods & ~req_mods) == 0 && !atomic_load(&g_ptt_chord_tainted)) {
        atomic_store(&g_ptt_mod_active, true);
        return true;
      }
      atomic_store(&g_ptt_mod_active, false);
      atomic_store(&g_ptt_chord_tainted, true);
      return false;
    }
  }
  return false;
}

static CGEventRef event_tap_callback(
  CGEventTapProxy proxy,
  CGEventType type,
  CGEventRef event,
  void *refcon
) {
  (void)proxy;
  (void)refcon;

  if (type == kCGEventTapDisabledByTimeout) {
    bool reenabled = false;
    if (g_event_tap != NULL) {
      CGEventTapEnable(g_event_tap, true);
      reenabled = CGEventTapIsEnabled(g_event_tap);
    }
    atomic_store(&g_tap_healthy, reenabled);
    if (reenabled) {
      /* Treat the brief disabled gap as recent input so background edits re-observe cfgInputQuietMs. */
      atomic_store(&g_last_target_input_ns, assist_monotonic_ns());
    } else {
      atomic_fetch_add(&g_revocation_seq, 1);
    }
    return event;
  }
  if (type == kCGEventTapDisabledByUserInput) {
    atomic_store(&g_tap_healthy, false);
    atomic_fetch_add(&g_revocation_seq, 1);
    return event;
  }

  uint64_t event_start_ns = assist_monotonic_ns();
  int64_t f41 = CGEventGetIntegerValueField(event, kCGEventSourceUnixProcessID);
  int64_t f87 = CGEventGetIntegerValueField(event, (CGEventField)87);
  /* Benign hardware pointer movement never interferes; avoid per-move proc_pidpath/NSWorkspace IPC. */
  if (type == kCGEventMouseMoved && f41 == 0 && f87 != 0) {
    return event;
  }
  int64_t f42 = CGEventGetIntegerValueField(event, kCGEventSourceUserData);
  int64_t f45 = CGEventGetIntegerValueField(event, kCGEventTargetUnixProcessID);

  /* Emergency shortcut: Control + Option + Command + Escape (keyCode 53) */
  if (atomic_load(&g_emergency_shortcut_enabled) && type == kCGEventKeyDown) {
    int64_t keycode = CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode);
    CGEventFlags flags = CGEventGetFlags(event);
    bool has_combo = (flags & kCGEventFlagMaskControl) && (flags & kCGEventFlagMaskAlternate) && (flags & kCGEventFlagMaskCommand);
    if (keycode == 53 && has_combo) {
      uint64_t now = assist_monotonic_ns();
      atomic_store(&g_stop_flag, true);
      pthread_mutex_lock(&g_state_lock);
      uint64_t seq = atomic_fetch_add(&g_revocation_seq, 1) + 1;
      if (g_stop_origin_kind == ASSIST_STOP_ORIGIN_NONE) {
        g_stop_origin_ns = now;
        g_stop_origin_seq = seq;
        g_stop_origin_kind = ASSIST_STOP_ORIGIN_EMERGENCY_KEY;
      }
      atomic_store(&g_last_revocation_latency_ns, assist_monotonic_ns() - event_start_ns);
      pthread_mutex_unlock(&g_state_lock);
      return event;
    }
  }

  /* Armed helper voice hotkeys (Carbon-consumed PTT chord and active-voice Escape) do not pause. */
  if (type == kCGEventKeyDown || type == kCGEventKeyUp || type == kCGEventFlagsChanged) {
    int64_t hk_keycode = CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode);
    uint64_t hk_flags = (uint64_t)CGEventGetFlags(event);
    if (assist_classify_hotkey_exemption((int64_t)type, hk_keycode, hk_flags)) {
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
    atomic_store(&g_paused_flag, true);
    pthread_mutex_lock(&g_state_lock);
    atomic_store(&g_last_target_input_ns, now);
    uint64_t seq = atomic_fetch_add(&g_revocation_seq, 1) + 1;
    if (g_pause_origin_kind == ASSIST_PAUSE_ORIGIN_NONE) {
      /* Preserve first pause transition origin & generation; later key-ups only advance latest input time. */
      g_pause_origin_ns = now;
      g_pause_origin_seq = seq;
      g_pause_origin_kind = ASSIST_PAUSE_ORIGIN_OBSERVER;
    }
    atomic_store(&g_last_revocation_latency_ns, now - event_start_ns);
    pthread_mutex_unlock(&g_state_lock);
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
  /* Never clear an already-latched terminal Stop or ownership loss during startup! */
  if (atomic_load(&g_stop_flag) || atomic_load(&g_ownership_lost_flag)) {
    pthread_mutex_unlock(&g_observer_lock);
    return false;
  }
  atomic_store(&g_target_pid, target_app_pid);
  atomic_store(&g_emergency_shortcut_enabled, enable_emergency_shortcut);
  assist_observer_set_ptt_shortcut(-1, 0, false);
  assist_observer_set_escape_cancel_armed(false);
  pthread_mutex_lock(&g_state_lock);
  if (atomic_load(&g_stop_flag) || atomic_load(&g_ownership_lost_flag)) {
    pthread_mutex_unlock(&g_state_lock);
    pthread_mutex_unlock(&g_observer_lock);
    return false;
  }
  atomic_store(&g_paused_flag, false);
  g_pause_origin_ns = 0;
  g_pause_origin_seq = 0;
  g_pause_origin_kind = ASSIST_PAUSE_ORIGIN_NONE;
  pthread_mutex_unlock(&g_state_lock);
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
  assist_observer_set_ptt_shortcut(-1, 0, false);
  assist_observer_set_escape_cancel_armed(false);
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
  pthread_mutex_lock(&g_state_lock);
  uint64_t seq = atomic_fetch_add(&g_revocation_seq, 1) + 1;
  if (g_stop_origin_kind == ASSIST_STOP_ORIGIN_NONE) {
    g_stop_origin_ns = t0;
    g_stop_origin_seq = seq;
    g_stop_origin_kind = ASSIST_STOP_ORIGIN_API;
  }
  atomic_store(&g_last_revocation_latency_ns, assist_monotonic_ns() - t0);
  pthread_mutex_unlock(&g_state_lock);
}

void assist_observer_trigger_takeover(void) {
  uint64_t t0 = assist_monotonic_ns();
  atomic_store(&g_paused_flag, true);
  pthread_mutex_lock(&g_state_lock);
  uint64_t seq = atomic_fetch_add(&g_revocation_seq, 1) + 1;
  if (g_pause_origin_kind == ASSIST_PAUSE_ORIGIN_NONE) {
    g_pause_origin_ns = t0;
    g_pause_origin_seq = seq;
    g_pause_origin_kind = ASSIST_PAUSE_ORIGIN_TAKEOVER;
  }
  atomic_store(&g_last_revocation_latency_ns, assist_monotonic_ns() - t0);
  pthread_mutex_unlock(&g_state_lock);
}

bool assist_observer_resume(void) {
  /* Termination permanently overrides pause: cannot resume after Stop, ownership loss, or when not paused. */
  pthread_mutex_lock(&g_state_lock);
  if (atomic_load(&g_stop_flag) || atomic_load(&g_ownership_lost_flag) || !atomic_load(&g_paused_flag)) {
    pthread_mutex_unlock(&g_state_lock);
    return false;
  }
  atomic_store(&g_paused_flag, false);
  g_pause_origin_ns = 0;
  g_pause_origin_seq = 0;
  g_pause_origin_kind = ASSIST_PAUSE_ORIGIN_NONE;
  atomic_fetch_add(&g_revocation_seq, 1);
  pthread_mutex_unlock(&g_state_lock);
  return true;
}

void assist_observer_trigger_ownership_loss(void) {
  uint64_t t0 = assist_monotonic_ns();
  atomic_store(&g_ownership_lost_flag, true);
  atomic_store(&g_stop_flag, true);
  pthread_mutex_lock(&g_state_lock);
  uint64_t seq = atomic_fetch_add(&g_revocation_seq, 1) + 1;
  if (g_stop_origin_kind == ASSIST_STOP_ORIGIN_NONE) {
    g_stop_origin_ns = t0;
    g_stop_origin_seq = seq;
    g_stop_origin_kind = ASSIST_STOP_ORIGIN_OWNERSHIP_LOSS;
  }
  atomic_store(&g_last_revocation_latency_ns, assist_monotonic_ns() - t0);
  pthread_mutex_unlock(&g_state_lock);
}

void assist_observer_snapshot(AssistObserverSnapshot *out_snapshot) {
  if (out_snapshot == NULL) return;
  pthread_mutex_lock(&g_state_lock);
  out_snapshot->stop_flag = atomic_load(&g_stop_flag);
  out_snapshot->paused_flag = atomic_load(&g_paused_flag);
  out_snapshot->ownership_lost_flag = atomic_load(&g_ownership_lost_flag);
  out_snapshot->revocation_seq = atomic_load(&g_revocation_seq);
  out_snapshot->tap_healthy = atomic_load(&g_tap_healthy);
  out_snapshot->last_target_input_ns = atomic_load(&g_last_target_input_ns);
  out_snapshot->last_revocation_latency_ns = atomic_load(&g_last_revocation_latency_ns);
  out_snapshot->pause_origin_ns = g_pause_origin_ns;
  out_snapshot->pause_origin_seq = g_pause_origin_seq;
  out_snapshot->pause_origin_kind = g_pause_origin_kind;
  out_snapshot->stop_origin_ns = g_stop_origin_ns;
  out_snapshot->stop_origin_seq = g_stop_origin_seq;
  out_snapshot->stop_origin_kind = g_stop_origin_kind;
  pthread_mutex_unlock(&g_state_lock);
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

static NSString *ax_copy_string(AXUIElementRef el, CFStringRef attr);
static bool ax_copy_bool(AXUIElementRef el, CFStringRef attr, bool fallback);
static uint32_t ax_window_cg_id(AXUIElementRef win);
static NSString *canonicalize_document_identity(NSString *raw);

char *assist_list_windows_json(int32_t filter_pid) {
  @autoreleasepool {
    CFArrayRef list = CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
      kCGNullWindowID
    );
    NSMutableArray *result = [NSMutableArray array];
    NSMutableSet<NSNumber *> *seen_pids = [NSMutableSet set];
    if (list != NULL) {
      CFIndex count = CFArrayGetCount(list);
      for (CFIndex i = 0; i < count; i++) {
        NSDictionary *info = (__bridge NSDictionary *)CFArrayGetValueAtIndex(list, i);
        NSNumber *owner_pid = info[(__bridge NSString *)kCGWindowOwnerPID];
        NSNumber *layer = info[(__bridge NSString *)kCGWindowLayer];
        if (owner_pid == nil || (layer != nil && layer.intValue != 0)) continue;
        if (filter_pid > 0 && owner_pid.intValue != filter_pid) continue;
        [seen_pids addObject:owner_pid];
      }
      if (filter_pid > 0) {
        [seen_pids addObject:@(filter_pid)];
      }

      /* Non-prompting AX document URI read (zero child traversal, zero value reads) when trusted. */
      NSMutableDictionary<NSNumber *, NSString *> *doc_by_cg_wid = [NSMutableDictionary dictionary];
      NSMutableOrderedSet<NSString *> *all_docs = [NSMutableOrderedSet orderedSet];
      if (AXIsProcessTrusted()) {
        for (NSNumber *pid_num in seen_pids) {
          int32_t pid = pid_num.intValue;
          if (pid <= 1) continue;
          AXUIElementRef ax_app = AXUIElementCreateApplication(pid);
          if (ax_app == NULL) continue;
          AXUIElementSetMessagingTimeout(ax_app, 0.15f);
          CFTypeRef wins_ref = NULL;
          if (AXUIElementCopyAttributeValue(ax_app, kAXWindowsAttribute, &wins_ref) == kAXErrorSuccess
              && wins_ref != NULL
              && CFGetTypeID(wins_ref) == CFArrayGetTypeID()) {
            CFArrayRef ax_wins = (CFArrayRef)wins_ref;
            CFIndex wcount = CFArrayGetCount(ax_wins);
            for (CFIndex wi = 0; wi < wcount; wi++) {
              AXUIElementRef ax_win = (AXUIElementRef)CFArrayGetValueAtIndex(ax_wins, wi);
              if (ax_copy_bool(ax_win, kAXMinimizedAttribute, false)) continue;
              NSString *raw_doc = ax_copy_string(ax_win, kAXDocumentAttribute);
              NSString *canon_doc = raw_doc != nil ? canonicalize_document_identity(raw_doc) : nil;
              if (canon_doc != nil && canon_doc.length > 0) {
                [all_docs addObject:canon_doc];
                uint32_t cg_wid = ax_window_cg_id(ax_win);
                if (cg_wid > 0) {
                  doc_by_cg_wid[@(cg_wid)] = canon_doc;
                }
              }
            }
          }
          if (wins_ref != NULL) CFRelease(wins_ref);
          CFRelease(ax_app);
        }
      }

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
        NSString *win_doc = win_id != nil ? doc_by_cg_wid[win_id] : nil;

        NSMutableDictionary *entry = [@{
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
        } mutableCopy];
        if (win_doc != nil && win_doc.length > 0) {
          entry[@"document"] = win_doc;
        }
        [result addObject:entry];
      }
      CFRelease(list);
      return json_object_to_cstr(@{ @"windows": result, @"documents": all_docs.array });
    }
    return json_object_to_cstr(@{ @"windows": result, @"documents": @[] });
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

static bool ax_copy_bool_strict_err(AXUIElementRef el, CFStringRef attr, bool *out_val, AXError *out_err) {
  CFTypeRef val = NULL;
  AXError err = AXUIElementCopyAttributeValue(el, attr, &val);
  if (out_err != NULL) *out_err = err;
  if (err != kAXErrorSuccess || val == NULL) return false;
  bool ok = false;
  if (CFGetTypeID(val) == CFBooleanGetTypeID()) {
    if (out_val != NULL) *out_val = CFBooleanGetValue((CFBooleanRef)val) ? true : false;
    ok = true;
  } else if (CFGetTypeID(val) == CFNumberGetTypeID()) {
    int n = 0;
    CFNumberGetValue((CFNumberRef)val, kCFNumberIntType, &n);
    if (out_val != NULL) *out_val = (n != 0);
    ok = true;
  } else if (out_err != NULL) {
    *out_err = kAXErrorIllegalArgument;
  }
  CFRelease(val);
  return ok;
}

static bool ax_copy_bool_strict(AXUIElementRef el, CFStringRef attr, bool *out_val) {
  return ax_copy_bool_strict_err(el, attr, out_val, NULL);
}

static bool ax_copy_bool(AXUIElementRef el, CFStringRef attr, bool fallback) {
  bool val = fallback;
  return ax_copy_bool_strict(el, attr, &val) ? val : fallback;
}

static bool ax_copy_frame_strict(AXUIElementRef el, CGRect *out_frame) {
  if (out_frame != NULL) *out_frame = CGRectZero;
  if (el == NULL) return false;
  CGPoint pos = CGPointZero;
  CGSize sz = CGSizeZero;
  CFTypeRef pos_val = NULL;
  CFTypeRef sz_val = NULL;
  bool pos_ok = false;
  bool sz_ok = false;
  if (AXUIElementCopyAttributeValue(el, kAXPositionAttribute, &pos_val) == kAXErrorSuccess && pos_val != NULL) {
    if (CFGetTypeID(pos_val) == AXValueGetTypeID()) {
      pos_ok = AXValueGetValue((AXValueRef)pos_val, kAXValueCGPointType, &pos) ? true : false;
    }
    CFRelease(pos_val);
  }
  if (AXUIElementCopyAttributeValue(el, kAXSizeAttribute, &sz_val) == kAXErrorSuccess && sz_val != NULL) {
    if (CFGetTypeID(sz_val) == AXValueGetTypeID()) {
      sz_ok = AXValueGetValue((AXValueRef)sz_val, kAXValueCGSizeType, &sz) ? true : false;
    }
    CFRelease(sz_val);
  }
  if (!pos_ok || !sz_ok
      || !isfinite(pos.x) || !isfinite(pos.y)
      || !isfinite(sz.width) || !isfinite(sz.height)
      || sz.width <= 0.0 || sz.height <= 0.0) {
    return false;
  }
  if (out_frame != NULL) *out_frame = CGRectMake(pos.x, pos.y, sz.width, sz.height);
  return true;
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
    || [role isEqualToString:@"AXDisclosureTriangle"]
    || [role isEqualToString:@"AXCheckBox"]
    || [role isEqualToString:@"AXRadioButton"]
    || [role isEqualToString:@"AXPopUpButton"]
    || [role isEqualToString:@"AXMenuButton"]
    || [role isEqualToString:@"AXRow"]
    || [role isEqualToString:@"AXOutlineRow"]
    || [role isEqualToString:@"AXTab"];
}

static bool is_excluded_overlay_role(NSString *role) {
  return [role isEqualToString:@"AXSheet"]
    || [role isEqualToString:@"AXPopover"]
    || [role isEqualToString:@"AXDrawer"]
    || [role isEqualToString:@"AXMenu"]
    || [role isEqualToString:@"AXMenuBar"]
    || [role isEqualToString:@"AXMenuItem"]
    || [role isEqualToString:@"AXHelpTag"];
}

static bool is_known_container_role(NSString *role) {
  return [role isEqualToString:@"AXWindow"]
    || [role isEqualToString:@"AXGroup"]
    || [role isEqualToString:@"AXScrollArea"]
    || [role isEqualToString:@"AXSplitGroup"]
    || [role isEqualToString:@"AXLayoutArea"]
    || [role isEqualToString:@"AXTable"]
    || [role isEqualToString:@"AXOutline"]
    || [role isEqualToString:@"AXTabGroup"]
    || [role isEqualToString:@"AXToolbar"]
    || [role isEqualToString:@"AXList"];
}

static bool ax_copy_int_strict(AXUIElementRef element, CFStringRef attr, int64_t *out_val) {
  if (out_val != NULL) *out_val = 0;
  if (element == NULL) return false;
  CFTypeRef ref = NULL;
  AXError err = AXUIElementCopyAttributeValue(element, attr, &ref);
  if (err != kAXErrorSuccess || ref == NULL) {
    if (ref != NULL) CFRelease(ref);
    return false;
  }
  bool ok = false;
  if (CFGetTypeID(ref) == CFNumberGetTypeID()) {
    int64_t val = 0;
    if (CFNumberGetValue((CFNumberRef)ref, kCFNumberSInt64Type, &val)) {
      if (out_val != NULL) *out_val = val;
      ok = true;
    }
  } else if (CFGetTypeID(ref) == CFBooleanGetTypeID()) {
    if (out_val != NULL) *out_val = CFBooleanGetValue((CFBooleanRef)ref) ? 1 : 0;
    ok = true;
  }
  CFRelease(ref);
  return ok;
}

static NSString *ax_copy_editable_text_value_strict(AXUIElementRef element, AXError *out_err) {
  AXError err = kAXErrorSuccess;
  NSString *val = ax_copy_string_strict(element, kAXValueAttribute, &err);
  if (err == kAXErrorSuccess && val != nil) {
    if (out_err != NULL) *out_err = kAXErrorSuccess;
    return val;
  }
  if (err == kAXErrorNoValue) {
    int64_t num_chars = -1;
    if (ax_copy_int_strict(element, CFSTR("AXNumberOfCharacters"), &num_chars) && num_chars == 0) {
      if (out_err != NULL) *out_err = kAXErrorSuccess;
      return @"";
    }
  }
  if (out_err != NULL) *out_err = err;
  return nil;
}

static bool is_identifier_in_list(NSString *identifier, const char * const *list, size_t count) {
  if (identifier == nil || identifier.length == 0 || list == NULL || count == 0) return false;
  const char *cid = identifier.UTF8String;
  if (cid == NULL || cid[0] == '\0') return false;
  for (size_t i = 0; i < count; i++) {
    if (list[i] != NULL && list[i][0] != '\0' && strcmp(cid, list[i]) == 0) {
      return true;
    }
  }
  return false;
}

static bool is_row_or_tab_control(NSString *role, bool inside_tab_group) {
  if ([role isEqualToString:@"AXRow"]
      || [role isEqualToString:@"AXOutlineRow"]
      || [role isEqualToString:@"AXTab"]) {
    return true;
  }
  return inside_tab_group
    && ([role isEqualToString:@"AXRadioButton"] || [role isEqualToString:@"AXButton"]);
}

static bool ascii_word_matches(const char *haystack_lower, const char *needle_lower) {
  if (haystack_lower == NULL || needle_lower == NULL || needle_lower[0] == '\0') return false;
  size_t nlen = strlen(needle_lower);
  const char *p = haystack_lower;
  while ((p = strstr(p, needle_lower)) != NULL) {
    bool left_ok = (p == haystack_lower) || !isalnum((unsigned char)p[-1]);
    bool right_ok = (p[nlen] == '\0') || !isalnum((unsigned char)p[nlen]);
    if (left_ok && right_ok) return true;
    p += 1;
  }
  return false;
}

static bool string_matches_high_impact_denylist(NSString *raw) {
  if (raw == nil || raw.length == 0) return false;
  NSString *lower = [raw lowercaseString];
  const char *utf8 = lower.UTF8String;
  if (utf8 == NULL || utf8[0] == '\0') return false;

  static const char * const kEnWords[] = {
    "send", "submit", "post", "publish", "share", "reply all",
    "delete", "remove", "trash", "erase", "format", "empty", "clear all", "overwrite",
    "pay", "buy", "purchase", "checkout", "confirm order", "authorize", "grant",
    "install", "uninstall", "quit",
  };
  for (size_t i = 0; i < sizeof(kEnWords) / sizeof(kEnWords[0]); i++) {
    if (ascii_word_matches(utf8, kEnWords[i])) return true;
  }

  static NSString * const kZhKeywords[] = {
    @"发送", @"提交", @"发布", @"分享", @"全部回复",
    @"删除", @"移除", @"移到废纸篓", @"抹掉", @"清空", @"覆盖",
    @"支付", @"购买", @"结账", @"授权", @"安装", @"退出",
  };
  for (size_t i = 0; i < sizeof(kZhKeywords) / sizeof(kZhKeywords[0]); i++) {
    if ([raw containsString:kZhKeywords[i]]) return true;
  }
  return false;
}

static bool ax_element_inside_sheet_or_system_dialog(AXUIElementRef control) {
  if (control == NULL) return false;
  AXUIElementRef current = (AXUIElementRef)CFRetain(control);
  bool found = false;
  for (int hop = 0; hop < 16; hop++) {
    CFTypeRef parent_ref = NULL;
    AXError err = AXUIElementCopyAttributeValue(current, CFSTR("AXParent"), &parent_ref);
    CFRelease(current);
    if (err != kAXErrorSuccess || parent_ref == NULL || CFGetTypeID(parent_ref) != AXUIElementGetTypeID()) {
      if (parent_ref != NULL) CFRelease(parent_ref);
      break;
    }
    current = (AXUIElementRef)parent_ref;
    NSString *p_role = ax_copy_string(current, kAXRoleAttribute) ?: @"";
    NSString *p_sub = ax_copy_string(current, kAXSubroleAttribute) ?: @"";
    if ([p_role isEqualToString:@"AXSheet"]
        || [p_role isEqualToString:@"AXSystemDialog"]
        || [p_sub isEqualToString:@"AXSystemDialog"]
        || [p_sub isEqualToString:@"AXDialog"]) {
      found = true;
      CFRelease(current);
      break;
    }
    if ([p_role isEqualToString:@"AXWindow"] || [p_role isEqualToString:@"AXApplication"]) {
      CFRelease(current);
      break;
    }
  }
  return found;
}

static bool is_denylisted_high_impact_control(
  AXUIElementRef control,
  NSString *role,
  NSString *subrole,
  NSString *identifier,
  NSString *reg_static_label,
  NSString *live_title
) {
  if ([role isEqualToString:@"AXPopUpButton"]
      || [role isEqualToString:@"AXMenuButton"]
      || [role isEqualToString:@"AXSheet"]
      || [role isEqualToString:@"AXSystemDialog"]
      || [subrole isEqualToString:@"AXSystemDialog"]) {
    return true;
  }
  if (ax_element_inside_sheet_or_system_dialog(control)) {
    return true;
  }
  if (string_matches_high_impact_denylist(identifier)
      || string_matches_high_impact_denylist(reg_static_label)
      || string_matches_high_impact_denylist(live_title)) {
    return true;
  }
  return false;
}

static bool is_allowlisted_static_visual_cue_meta(NSString *role, NSString *subrole, NSString *identifier) {
  if (![role isEqualToString:@"AXImage"]) return false;
  if (identifier == nil || ![identifier isEqualToString:@"fixture-static-visual-cue"]) return false;
  if (is_secure_control(role, subrole, identifier)) return false;
  if (subrole != nil && subrole.length > 0 && ![subrole isEqualToString:@"AXStaticVisualCue"]) return false;
  return true;
}

static bool ax_attr_is_empty_or_absent(AXUIElementRef el, CFStringRef attr) {
  CFTypeRef val = NULL;
  AXError err = AXUIElementCopyAttributeValue(el, attr, &val);
  if (err == kAXErrorAttributeUnsupported || err == kAXErrorNoValue) {
    if (val != NULL) CFRelease(val);
    return true;
  }
  if (err != kAXErrorSuccess) {
    if (val != NULL) CFRelease(val);
    return false;
  }
  if (val == NULL) return true;
  bool empty = false;
  if (CFGetTypeID(val) == CFStringGetTypeID()) {
    empty = (CFStringGetLength((CFStringRef)val) == 0);
  }
  CFRelease(val);
  return empty;
}

static bool ax_window_has_sheets(AXUIElementRef win, bool *out_error) {
  if (out_error != NULL) *out_error = false;
  if (win == NULL) {
    if (out_error != NULL) *out_error = true;
    return true;
  }
  CFTypeRef sheets_ref = NULL;
  AXError err = AXUIElementCopyAttributeValue(win, CFSTR("AXSheets"), &sheets_ref);
  if (err == kAXErrorAttributeUnsupported || err == kAXErrorNoValue) {
    if (sheets_ref != NULL) CFRelease(sheets_ref);
    return false;
  }
  if (err != kAXErrorSuccess || sheets_ref == NULL) {
    if (sheets_ref != NULL) CFRelease(sheets_ref);
    if (out_error != NULL) *out_error = true;
    return true;
  }
  bool has_sheets = true;
  if (CFGetTypeID(sheets_ref) == CFArrayGetTypeID()) {
    has_sheets = (CFArrayGetCount((CFArrayRef)sheets_ref) > 0);
  } else if (out_error != NULL) {
    *out_error = true;
  }
  CFRelease(sheets_ref);
  return has_sheets;
}

static uint32_t ax_window_cg_id(AXUIElementRef win) {
  if (win == NULL || _AXUIElementGetWindow == NULL) return 0;
  CGWindowID wid = kCGNullWindowID;
  if (_AXUIElementGetWindow(win, &wid) == kAXErrorSuccess && wid != kCGNullWindowID) {
    return (uint32_t)wid;
  }
  return 0;
}

/* Conditional atomic compare-and-swap AX attributes required for background edits.
   Controls MUST prove BOTH settable AXOctopusConditionalValue AND readable monotonic
   AXOctopusEditRevision ("<incarnation>:<manualEditVersion>") so delayed writes cannot
   overwrite intervening manual edits even when the user types and clears back to the original value. */
static CFStringRef const kAssistConditionalValueAttr = CFSTR("AXOctopusConditionalValue");
static CFStringRef const kAssistEditRevisionAttr = CFSTR("AXOctopusEditRevision");

static bool parse_edit_revision(NSString *rev, int64_t *out_incarnation, int64_t *out_manual_version) {
  if (rev == nil || rev.length == 0 || rev.length > 48) return false;
  NSArray<NSString *> *parts = [rev componentsSeparatedByString:@":"];
  if (parts.count != 2) return false;
  NSString *incStr = parts[0];
  NSString *manStr = parts[1];
  if (incStr.length == 0 || manStr.length == 0) return false;
  const char *cInc = incStr.UTF8String;
  const char *cMan = manStr.UTF8String;
  if (cInc == NULL || cMan == NULL) return false;
  for (const char *p = cInc; *p != '\0'; p++) {
    if (*p < '0' || *p > '9') return false;
  }
  for (const char *p = cMan; *p != '\0'; p++) {
    if (*p < '0' || *p > '9') return false;
  }
  if (out_incarnation != NULL) *out_incarnation = strtoll(cInc, NULL, 10);
  if (out_manual_version != NULL) *out_manual_version = strtoll(cMan, NULL, 10);
  return true;
}

static NSString *read_edit_revision(AXUIElementRef element) {
  if (element == NULL) return nil;
  AXError err = kAXErrorSuccess;
  NSString *rev = ax_copy_string_strict(element, kAssistEditRevisionAttr, &err);
  if (err != kAXErrorSuccess || rev == nil) return nil;
  if (!parse_edit_revision(rev, NULL, NULL)) return nil;
  return rev;
}

static bool control_supports_conditional_write(AXUIElementRef element, NSString **out_revision) {
  if (out_revision != NULL) *out_revision = nil;
  if (element == NULL) return false;
  Boolean settable = false;
  AXError err = AXUIElementIsAttributeSettable(element, kAssistConditionalValueAttr, &settable);
  if (err != kAXErrorSuccess || !settable) return false;
  NSString *rev = read_edit_revision(element);
  if (rev == nil) return false;
  if (out_revision != NULL) *out_revision = rev;
  return true;
}

static bool control_supports_standard_ax_value_write(AXUIElementRef element) {
  if (element == NULL) return false;
  Boolean settable = false;
  AXError err = AXUIElementIsAttributeSettable(element, kAXValueAttribute, &settable);
  return err == kAXErrorSuccess && settable;
}

typedef struct {
  char token[48];
  int32_t pid;
  uint64_t proc_start_sec;
  uint64_t proc_start_usec;
  int32_t window_index;
  AXUIElementRef window_ref;
  AXUIElementRef control_ref;
  char window_title[256];
  char document[512];
  char role[64];
  char identifier[128];
  char static_label[256];
  char edit_revision[64];
  bool supports_conditional_write;
} AssistObservedControlEntry;

typedef struct {
  int32_t pid;
  uint64_t proc_start_sec;
  uint64_t proc_start_usec;
  int32_t window_index;
  uint32_t cg_window_id;
  AXUIElementRef window_ref;
  char window_title[256];
  char document[512];
  char layout_digest[65];
  char layout_revision[64];
  CGRect bounds;
} AssistObservedWindowEntry;

#define MAX_OBSERVED_CONTROLS 1024
#define MAX_OBSERVED_WINDOWS 64
static pthread_mutex_t g_obs_registry_mutex = PTHREAD_MUTEX_INITIALIZER;
static AssistObservedControlEntry g_obs_registry[MAX_OBSERVED_CONTROLS];
static size_t g_obs_registry_count = 0;
static AssistObservedWindowEntry g_obs_windows[MAX_OBSERVED_WINDOWS];
static size_t g_obs_windows_count = 0;
static uint64_t g_obs_generation = 0;

static void clear_observed_controls_locked(void) {
  for (size_t i = 0; i < g_obs_registry_count; i++) {
    if (g_obs_registry[i].window_ref != NULL) CFRelease(g_obs_registry[i].window_ref);
    if (g_obs_registry[i].control_ref != NULL) CFRelease(g_obs_registry[i].control_ref);
  }
  g_obs_registry_count = 0;
  for (size_t i = 0; i < g_obs_windows_count; i++) {
    if (g_obs_windows[i].window_ref != NULL) CFRelease(g_obs_windows[i].window_ref);
  }
  g_obs_windows_count = 0;
}

static bool register_observed_window(
  int32_t pid,
  uint64_t start_sec,
  uint64_t start_usec,
  int32_t window_index,
  uint32_t cg_window_id,
  AXUIElementRef window_ref,
  NSString *window_title,
  NSString *document,
  const char *layout_digest,
  const char *layout_revision,
  CGRect bounds
) {
  if (window_ref == NULL) return false;
  pthread_mutex_lock(&g_obs_registry_mutex);
  if (g_obs_windows_count < MAX_OBSERVED_WINDOWS) {
    AssistObservedWindowEntry *w = &g_obs_windows[g_obs_windows_count];
    memset(w, 0, sizeof(*w));
    w->pid = pid;
    w->proc_start_sec = start_sec;
    w->proc_start_usec = start_usec;
    w->window_index = window_index;
    w->cg_window_id = cg_window_id;
    w->window_ref = (AXUIElementRef)CFRetain(window_ref);
    strlcpy(w->window_title, window_title ? window_title.UTF8String : "", sizeof(w->window_title));
    strlcpy(w->document, document ? document.UTF8String : "", sizeof(w->document));
    strlcpy(w->layout_digest, layout_digest ? layout_digest : "", sizeof(w->layout_digest));
    strlcpy(w->layout_revision, layout_revision ? layout_revision : "", sizeof(w->layout_revision));
    w->bounds = bounds;
    g_obs_windows_count++;
    pthread_mutex_unlock(&g_obs_registry_mutex);
    return true;
  }
  pthread_mutex_unlock(&g_obs_registry_mutex);
  return false;
}

static size_t observed_window_count_for_pid(int32_t target_pid) {
  pthread_mutex_lock(&g_obs_registry_mutex);
  size_t count = 0;
  for (size_t i = 0; i < g_obs_windows_count; i++) {
    if (g_obs_windows[i].pid == target_pid) count++;
  }
  pthread_mutex_unlock(&g_obs_registry_mutex);
  return count;
}

static bool lookup_observed_window_by_ref(
  int32_t target_pid,
  AXUIElementRef live_ref,
  AssistObservedWindowEntry *out_copy
) {
  if (live_ref == NULL) return false;
  pthread_mutex_lock(&g_obs_registry_mutex);
  int match_idx = -1;
  int match_count = 0;
  for (size_t i = 0; i < g_obs_windows_count; i++) {
    AssistObservedWindowEntry *w = &g_obs_windows[i];
    if (w->pid != target_pid || w->window_ref == NULL) continue;
    if (CFEqual(w->window_ref, live_ref)) {
      match_idx = (int)i;
      match_count++;
    }
  }
  if (match_count == 1 && match_idx >= 0) {
    *out_copy = g_obs_windows[match_idx];
    out_copy->window_ref = (AXUIElementRef)CFRetain(out_copy->window_ref);
    pthread_mutex_unlock(&g_obs_registry_mutex);
    return true;
  }
  pthread_mutex_unlock(&g_obs_registry_mutex);
  return false;
}

static bool lookup_observed_window(
  int32_t target_pid,
  int32_t window_index,
  uint32_t expected_cg_window_id,
  AssistObservedWindowEntry *out_copy
) {
  pthread_mutex_lock(&g_obs_registry_mutex);
  int match_idx = -1;
  int match_count = 0;
  for (size_t i = 0; i < g_obs_windows_count; i++) {
    AssistObservedWindowEntry *w = &g_obs_windows[i];
    if (w->pid != target_pid || w->window_index != window_index) continue;
    if (expected_cg_window_id != 0 && w->cg_window_id != expected_cg_window_id) continue;
    match_idx = (int)i;
    match_count++;
  }
  if (match_count == 1 && match_idx >= 0) {
    *out_copy = g_obs_windows[match_idx];
    out_copy->window_ref = (AXUIElementRef)CFRetain(out_copy->window_ref);
    pthread_mutex_unlock(&g_obs_registry_mutex);
    return true;
  }
  pthread_mutex_unlock(&g_obs_registry_mutex);
  return false;
}

static bool register_observed_control(
  int32_t pid,
  uint64_t start_sec,
  uint64_t start_usec,
  int32_t window_index,
  AXUIElementRef window_ref,
  AXUIElementRef control_ref,
  NSString *window_title,
  NSString *document,
  NSString *role,
  NSString *identifier,
  NSString *static_label,
  NSString *edit_revision,
  bool supports_conditional_write,
  char *out_token,
  size_t out_token_len
) {
  pthread_mutex_lock(&g_obs_registry_mutex);
  if (g_obs_registry_count >= MAX_OBSERVED_CONTROLS) {
    pthread_mutex_unlock(&g_obs_registry_mutex);
    return false;
  }
  AssistObservedControlEntry *e = &g_obs_registry[g_obs_registry_count];
  memset(e, 0, sizeof(*e));
  snprintf(e->token, sizeof(e->token), "el_%llu_%zu", (unsigned long long)g_obs_generation, g_obs_registry_count);
  e->pid = pid;
  e->proc_start_sec = start_sec;
  e->proc_start_usec = start_usec;
  e->window_index = window_index;
  e->window_ref = (AXUIElementRef)CFRetain(window_ref);
  e->control_ref = (AXUIElementRef)CFRetain(control_ref);
  strlcpy(e->window_title, window_title ? window_title.UTF8String : "", sizeof(e->window_title));
  strlcpy(e->document, document ? document.UTF8String : "", sizeof(e->document));
  strlcpy(e->role, role ? role.UTF8String : "", sizeof(e->role));
  strlcpy(e->identifier, identifier ? identifier.UTF8String : "", sizeof(e->identifier));
  strlcpy(e->static_label, static_label ? static_label.UTF8String : "", sizeof(e->static_label));
  strlcpy(e->edit_revision, edit_revision ? edit_revision.UTF8String : "", sizeof(e->edit_revision));
  e->supports_conditional_write = supports_conditional_write;
  g_obs_registry_count++;
  strlcpy(out_token, e->token, out_token_len);
  pthread_mutex_unlock(&g_obs_registry_mutex);
  return true;
}

/* Reject any path containing `.` or `..` traversal segments before URL or lexical normalization
   so symlinks such as `scope/jump/../fixtureA` can NEVER be lexically collapsed onto `scope/fixtureA`. */
static bool path_has_dot_segments(NSString *path) {
  if (path == nil || path.length == 0) return true;
  NSArray<NSString *> *parts = [path componentsSeparatedByString:@"/"];
  for (NSString *seg in parts) {
    if ([seg isEqualToString:@"."] || [seg isEqualToString:@".."]) {
      return true;
    }
  }
  return false;
}

/* Collapse redundant slashes without stripping whitespace or collapsing `.`/`..` segments. */
static NSString *collapse_redundant_slashes(NSString *fsPath) {
  if (fsPath == nil || fsPath.length == 0 || ![fsPath hasPrefix:@"/"]) return nil;
  NSArray<NSString *> *parts = [fsPath componentsSeparatedByString:@"/"];
  NSMutableArray<NSString *> *kept = [NSMutableArray arrayWithCapacity:parts.count];
  for (NSString *seg in parts) {
    if (seg.length == 0) continue;
    if ([seg isEqualToString:@"."] || [seg isEqualToString:@".."]) return nil;
    [kept addObject:seg];
  }
  if (kept.count == 0) return @"/";
  return [@"/" stringByAppendingString:[kept componentsJoinedByString:@"/"]];
}

/* Canonicalize an unambiguous local document identity (`file://` URL with empty/localhost
   authority or absolute POSIX path). Rejects `.` / `..` parent traversal segments BEFORE
   URL parsing or lexical normalization so symlink parent aliases can never collide with
   an authorized document. Preserves leading/trailing whitespace verbatim and rejects empty
   strings, embedded NUL bytes, remote `file://` hosts, query/fragment/credential components,
   bare basenames, window titles, and relative paths. */
static bool is_positive_decimal_digits(NSString *s) {
  if (s == nil || s.length == 0 || s.length > 10) return false;
  unichar first = [s characterAtIndex:0];
  if (first < '1' || first > '9') return false;
  for (NSUInteger i = 1; i < s.length; i++) {
    unichar ch = [s characterAtIndex:i];
    if (ch < '0' || ch > '9') return false;
  }
  return true;
}

static NSString *canonicalize_document_identity(NSString *raw) {
  if (raw == nil || raw.length == 0) return nil;
  if ([raw rangeOfString:@"\0"].location != NSNotFound) return nil;

  if ([raw hasPrefix:@"octopus-app://"]) {
    NSString *pidPart = [raw substringFromIndex:14];
    return is_positive_decimal_digits(pidPart) ? [raw copy] : nil;
  }
  if ([raw hasPrefix:@"octopus-window://"]) {
    NSString *rest = [raw substringFromIndex:17];
    NSArray<NSString *> *parts = [rest componentsSeparatedByString:@"/"];
    if (parts.count == 2 && is_positive_decimal_digits(parts[0]) && is_positive_decimal_digits(parts[1])) {
      return [raw copy];
    }
    return nil;
  }

  NSString *fsPath = nil;
  if ([raw hasPrefix:@"file://"]) {
    /* Reject unencoded leading/trailing whitespace, ANY ASCII control char (tabs/CR/LF/NUL/DEL),
       backslashes, and raw query/fragment delimiters (including empty `?` or `#`) BEFORE URL parsing
       so TS and native Objective-C canonicalization stay 100% identical! */
    unichar firstCh = [raw characterAtIndex:0];
    unichar lastCh = [raw characterAtIndex:raw.length - 1];
    if (firstCh <= 0x20 || lastCh <= 0x20) return nil;
    for (NSUInteger idx = 0; idx < raw.length; idx++) {
      unichar ch = [raw characterAtIndex:idx];
      if (ch < 0x20 || ch == 0x7F || ch == '\\' || ch == '?' || ch == '#') {
        return nil;
      }
    }

    /* Inspect raw URI path BEFORE NSURLComponents/URL resolution can collapse `..` or percent-encoded dots/slashes/controls. */
    NSString *afterScheme = [raw substringFromIndex:7];
    NSRange slashRange = [afterScheme rangeOfString:@"/"];
    if (slashRange.location == NSNotFound) return nil;
    NSString *rawPathPart = [afterScheme substringFromIndex:slashRange.location];
    if ([rawPathPart rangeOfString:@"%2e" options:NSCaseInsensitiveSearch].location != NSNotFound
        || [rawPathPart rangeOfString:@"%2f" options:NSCaseInsensitiveSearch].location != NSNotFound
        || [rawPathPart rangeOfString:@"%5c" options:NSCaseInsensitiveSearch].location != NSNotFound
        || [rawPathPart rangeOfString:@"%00" options:NSCaseInsensitiveSearch].location != NSNotFound
        || [rawPathPart rangeOfString:@"%09" options:NSCaseInsensitiveSearch].location != NSNotFound
        || [rawPathPart rangeOfString:@"%0a" options:NSCaseInsensitiveSearch].location != NSNotFound
        || [rawPathPart rangeOfString:@"%0d" options:NSCaseInsensitiveSearch].location != NSNotFound) {
      return nil;
    }
    if (path_has_dot_segments(rawPathPart)) return nil;

    NSURLComponents *comps = [NSURLComponents componentsWithString:raw];
    if (comps == nil || ![comps.scheme.lowercaseString isEqualToString:@"file"]) return nil;
    if (comps.query != nil || comps.fragment != nil || comps.user != nil
        || comps.password != nil || comps.port != nil) {
      return nil;
    }
    NSString *host = comps.host;
    if (host != nil && host.length > 0 && ![host.lowercaseString isEqualToString:@"localhost"]) {
      /* Remote authority (e.g. file://remote-host/tmp/a) is NEVER a local document identity! */
      return nil;
    }
    NSString *decodedPath = comps.path;
    if (decodedPath == nil || decodedPath.length == 0 || ![decodedPath hasPrefix:@"/"]) return nil;
    if ([decodedPath rangeOfString:@"\0"].location != NSNotFound) return nil;
    if (path_has_dot_segments(decodedPath)) return nil;
    fsPath = decodedPath;
  } else if ([raw hasPrefix:@"/"]) {
    if (path_has_dot_segments(raw)) return nil;
    fsPath = raw;
  } else {
    /* Bare basename, title, or non-file scheme is NEVER a unique document identity! */
    return nil;
  }

  NSString *standardized = collapse_redundant_slashes(fsPath);
  if (standardized == nil || standardized.length == 0 || ![standardized hasPrefix:@"/"]) return nil;
  char resolved[PATH_MAX];
  const char *utf8Path = standardized.UTF8String;
  if (utf8Path == NULL) return nil;
  if (realpath(utf8Path, resolved) != NULL) {
    standardized = [NSString stringWithUTF8String:resolved];
  } else {
    /* Canonicalize macOS /tmp -> /private/tmp prefix even when a virtual/nonexistent path is tested. */
    if ([standardized hasPrefix:@"/tmp/"] || [standardized isEqualToString:@"/tmp"]) {
      standardized = [@"/private" stringByAppendingString:standardized];
    } else if ([standardized hasPrefix:@"/var/"] || [standardized isEqualToString:@"/var"]) {
      standardized = [@"/private" stringByAppendingString:standardized];
    }
  }
  NSURL *canonUrl = [NSURL fileURLWithPath:standardized isDirectory:NO];
  return canonUrl.absoluteString;
}

static bool document_matches_scope(
  NSString *doc,
  const char * const *allowed_documents,
  size_t allowed_documents_count
) {
  /* Fail closed: empty document scope NEVER grants access to any window! */
  if (allowed_documents == NULL || allowed_documents_count == 0) return false;
  NSString *canon_doc = canonicalize_document_identity(doc);
  if (canon_doc == nil) return false;
  NSString *app_scope = nil;
  if ([canon_doc hasPrefix:@"octopus-window://"]) {
    NSString *rest = [canon_doc substringFromIndex:17];
    NSRange slash = [rest rangeOfString:@"/"];
    if (slash.location != NSNotFound && slash.location > 0) {
      app_scope = [NSString stringWithFormat:@"octopus-app://%@", [rest substringToIndex:slash.location]];
    }
  }
  for (size_t i = 0; i < allowed_documents_count; i++) {
    if (allowed_documents[i] == NULL || allowed_documents[i][0] == '\0') continue;
    NSString *allowed = [NSString stringWithUTF8String:allowed_documents[i]];
    NSString *canon_allowed = canonicalize_document_identity(allowed);
    if (canon_allowed != nil
        && ([canon_doc isEqualToString:canon_allowed]
            || (app_scope != nil && [app_scope isEqualToString:canon_allowed]))) {
      return true;
    }
  }
  return false;
}

static bool control_matches_allowlist_rules(
  NSString *role,
  NSString *identifier,
  const char * const *allowed_roles,
  const char * const *allowed_identifiers,
  size_t allowed_rules_count
) {
  if (allowed_rules_count == 0) return true;
  for (size_t i = 0; i < allowed_rules_count; i++) {
    const char *r = (allowed_roles != NULL) ? allowed_roles[i] : NULL;
    const char *id_rule = (allowed_identifiers != NULL) ? allowed_identifiers[i] : NULL;
    if (r == NULL || r[0] == '\0') continue;
    NSString *req_role = [NSString stringWithUTF8String:r];
    if (![role isEqualToString:req_role]) continue;
    if (id_rule == NULL || id_rule[0] == '\0') return true;
    NSString *req_id = [NSString stringWithUTF8String:id_rule];
    if ([identifier isEqualToString:req_id]) return true;
  }
  return false;
}

typedef struct {
  bool enumeration_complete;
  bool unknown_child_encountered;
  bool missing_mask_geometry;
  bool has_sheets_or_overlays;
  int nodes_visited;
  int unidentified_rows_emitted;
  CGRect window_bounds;
} AssistWindowVisualAudit;

static void add_mask_rect_entry(NSMutableArray *arr, NSString *reason, CGRect frame) {
  [arr addObject:@{
    @"reason": reason,
    @"x": @(frame.origin.x),
    @"y": @(frame.origin.y),
    @"width": @(frame.size.width),
    @"height": @(frame.size.height),
  }];
}

static bool ax_optional_string_ok(AXError err) {
  return err == kAXErrorSuccess || err == kAXErrorAttributeUnsupported || err == kAXErrorNoValue;
}

static CFStringRef const kAssistLayoutRevisionAttr = CFSTR("AXOctopusLayoutRevision");

static bool parse_canonical_positive_u64(const char *s, uint64_t *out_val) {
  if (s == NULL || s[0] == '\0' || s[0] < '1' || s[0] > '9') return false;
  size_t len = 0;
  for (const char *p = s; *p != '\0'; p++) {
    if (*p < '0' || *p > '9') return false;
    len++;
    if (len > 20) return false;
  }
  errno = 0;
  char *endptr = NULL;
  unsigned long long v = strtoull(s, &endptr, 10);
  if (errno == ERANGE || endptr == NULL || *endptr != '\0' || v == 0ULL) return false;
  if (out_val != NULL) *out_val = (uint64_t)v;
  return true;
}

/* Parse canonical read-only structural fixture layout revision "<windowIncarnation>:<monotonicLayoutSeq>".
   Both components must be positive canonical UInt64 decimal (no leading zero, sign, whitespace, or overflow). */
static bool parse_layout_revision(NSString *rev, uint64_t *out_incarnation, uint64_t *out_seq) {
  if (rev == nil || rev.length < 3 || rev.length > 42) return false;
  const char *cstr = rev.UTF8String;
  if (cstr == NULL) return false;
  const char *colon = strchr(cstr, ':');
  if (colon == NULL || strchr(colon + 1, ':') != NULL) return false;
  size_t inc_len = (size_t)(colon - cstr);
  if (inc_len == 0 || inc_len > 20) return false;
  char inc_buf[24];
  memcpy(inc_buf, cstr, inc_len);
  inc_buf[inc_len] = '\0';
  uint64_t inc = 0;
  uint64_t seq = 0;
  if (!parse_canonical_positive_u64(inc_buf, &inc) || !parse_canonical_positive_u64(colon + 1, &seq)) {
    return false;
  }
  if (out_incarnation != NULL) *out_incarnation = inc;
  if (out_seq != NULL) *out_seq = seq;
  return true;
}

static NSString *read_layout_revision_strict(AXUIElementRef win) {
  if (win == NULL) return nil;
  AXError err = kAXErrorSuccess;
  NSString *rev = ax_copy_string_strict(win, kAssistLayoutRevisionAttr, &err);
  if (err != kAXErrorSuccess || rev == nil) return nil;
  if (!parse_layout_revision(rev, NULL, NULL)) return nil;
  return rev;
}

static bool compute_window_layout_digest(
  uint32_t cg_window_id,
  NSString *title,
  NSString *doc,
  NSString *layout_revision,
  CGRect win_bounds,
  const AssistWindowVisualAudit *audit,
  NSArray *visual_cues,
  NSArray *visual_mask_rects,
  char *out_hex,
  size_t out_len
) {
  if (out_hex == NULL || out_len < 65 || audit == NULL) return false;
  out_hex[0] = '\0';
  NSDictionary *canonical = @{
    @"cgWindowId": @(cg_window_id),
    @"title": title ?: @"",
    @"document": doc ?: @"",
    @"layoutRevision": layout_revision ?: @"",
    @"bounds": @{
      @"x": @(win_bounds.origin.x),
      @"y": @(win_bounds.origin.y),
      @"width": @(win_bounds.size.width),
      @"height": @(win_bounds.size.height),
    },
    @"enumerationComplete": audit->enumeration_complete ? @YES : @NO,
    @"unknownChildEncountered": audit->unknown_child_encountered ? @YES : @NO,
    @"missingMaskGeometry": audit->missing_mask_geometry ? @YES : @NO,
    @"hasSheetsOrOverlays": audit->has_sheets_or_overlays ? @YES : @NO,
    @"visualCues": visual_cues ?: @[],
    @"visualMaskRects": visual_mask_rects ?: @[],
  };
  NSError *err = nil;
  NSData *data = [NSJSONSerialization dataWithJSONObject:canonical options:NSJSONWritingSortedKeys error:&err];
  if (data == nil || err != nil) return false;
  unsigned char digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
  for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) {
    snprintf(out_hex + i * 2, out_len - (size_t)(i * 2), "%02x", digest[i]);
  }
  out_hex[64] = '\0';
  return true;
}

static bool collect_deadline_or_revoked(uint64_t deadline_ns) {
  return atomic_load(&g_stop_flag)
    || atomic_load(&g_ownership_lost_flag)
    || atomic_load(&g_paused_flag)
    || (deadline_ns > 0 && assist_monotonic_ns() >= deadline_ns);
}

static NSString *effective_window_document_identity(
  int32_t target_pid,
  AXUIElementRef win,
  NSString *raw_doc
) {
  if (raw_doc != nil && raw_doc.length > 0) {
    return raw_doc;
  }
  if (target_pid <= 0) return nil;
  uint32_t wid = win != NULL ? ax_window_cg_id(win) : 0;
  if (wid > 0) {
    return [NSString stringWithFormat:@"octopus-window://%d/%u", target_pid, wid];
  }
  return [NSString stringWithFormat:@"octopus-app://%d", target_pid];
}

static void collect_controls_recursive_impl(
  AXUIElementRef element,
  AXUIElementRef window_ref,
  int32_t target_pid,
  uint64_t proc_start_sec,
  uint64_t proc_start_usec,
  int window_index,
  NSString *window_title,
  NSString *window_doc,
  int depth,
  int max_nodes,
  bool allow_edit_value_reads,
  bool collect_visual_audit,
  bool register_ui_controls,
  bool inside_list_container,
  bool inside_tab_group,
  uint64_t deadline_ns,
  const char * const *allowed_roles,
  const char * const *allowed_identifiers,
  size_t allowed_rules_count,
  const char * const *ui_allowed_identifiers,
  size_t ui_allowed_identifiers_count,
  NSMutableArray *controls,
  NSMutableArray *mask_rects,
  NSMutableArray *visual_cues,
  NSMutableArray *visual_mask_rects,
  AssistWindowVisualAudit *audit,
  uint64_t *out_secure_reads_attempted
) {
  if (element == NULL) return;
  if (collect_deadline_or_revoked(deadline_ns)) {
    audit->enumeration_complete = false;
    return;
  }
  int max_visited_nodes = collect_visual_audit
    ? max_nodes
    : ((max_nodes > 0 && max_nodes < 16384 / 16) ? (max_nodes * 16) : 16384);
  if (depth > 16 || (int)controls.count >= max_nodes || audit->nodes_visited >= max_visited_nodes) {
    audit->enumeration_complete = false;
    return;
  }
  audit->nodes_visited++;

  /* Classification-first: resolve role, subrole, and identifier errors BEFORE ANY value-bearing access. */
  AXError role_err = kAXErrorSuccess;
  NSString *role = ax_copy_string_strict(element, kAXRoleAttribute, &role_err);
  if (collect_deadline_or_revoked(deadline_ns)) {
    audit->enumeration_complete = false;
    return;
  }
  if (role_err != kAXErrorSuccess || role == nil || role.length == 0) {
    audit->unknown_child_encountered = true;
    audit->enumeration_complete = false;
    return;
  }
  AXError sub_err = kAXErrorSuccess;
  NSString *subrole = ax_copy_string_strict(element, kAXSubroleAttribute, &sub_err);
  if (collect_deadline_or_revoked(deadline_ns)) {
    audit->enumeration_complete = false;
    return;
  }
  if (!ax_optional_string_ok(sub_err)) {
    /* Fail closed immediately on uncertain subrole: zero value-bearing reads and no control/cue emission! */
    audit->unknown_child_encountered = true;
    audit->enumeration_complete = false;
    return;
  }
  if (subrole == nil) subrole = @"";
  AXError id_err = kAXErrorSuccess;
  NSString *identifier = ax_copy_string_strict(element, kAXIdentifierAttribute, &id_err);
  if (collect_deadline_or_revoked(deadline_ns)) {
    audit->enumeration_complete = false;
    return;
  }
  if (!ax_optional_string_ok(id_err)) {
    /* Fail closed immediately on uncertain identifier: zero value-bearing reads and no control/cue emission! */
    audit->unknown_child_encountered = true;
    audit->enumeration_complete = false;
    return;
  }
  if (identifier == nil) identifier = @"";

  if (is_excluded_overlay_role(role)) {
    audit->has_sheets_or_overlays = true;
    audit->enumeration_complete = false;
    return;
  }

  if (is_secure_control(role, subrole, identifier)) {
    /* ZERO reads of kAXValueAttribute on secure controls! Record mask rect only. */
    CGRect frame = CGRectZero;
    if (ax_copy_frame_strict(element, &frame)) {
      add_mask_rect_entry(mask_rects, @"secure_field", frame);
      if (collect_visual_audit) {
        add_mask_rect_entry(visual_mask_rects, @"secure_field", frame);
      }
    } else {
      audit->missing_mask_geometry = true;
      audit->enumeration_complete = false;
    }
    (void)out_secure_reads_attempted;
    return;
  }

  if ([role isEqualToString:@"AXStaticText"]) {
    CGRect frame = CGRectZero;
    bool dyn = is_dynamic_or_reflected_static_text(identifier, role, subrole);
    if (ax_copy_frame_strict(element, &frame)) {
      if (dyn) {
        add_mask_rect_entry(mask_rects, @"reflected_or_dynamic_text", frame);
        if (collect_visual_audit) {
          add_mask_rect_entry(visual_mask_rects, @"reflected_or_dynamic_text", frame);
        }
      } else if (collect_visual_audit) {
        /* Mask all non-visual text (including ambiguous or unverified static text) for image capture. */
        add_mask_rect_entry(visual_mask_rects, @"ambiguous_text", frame);
      }
    } else {
      audit->missing_mask_geometry = true;
      audit->enumeration_complete = false;
    }
    return;
  }

  if ([role isEqualToString:@"AXImage"]) {
    /* Never perform visual cue inspection or value reads on text-only or ineligible tasks. */
    if (!collect_visual_audit) {
      return;
    }
    if (is_allowlisted_static_visual_cue_meta(role, subrole, identifier)) {
      /* ZERO kAXValueAttribute reads on AXImage! Only inspect non-value-bearing metadata and strict frame. */
      if (collect_deadline_or_revoked(deadline_ns)) {
        audit->enumeration_complete = false;
        return;
      }
      bool no_title = ax_attr_is_empty_or_absent(element, kAXTitleAttribute);
      if (collect_deadline_or_revoked(deadline_ns)) {
        audit->enumeration_complete = false;
        return;
      }
      bool no_desc = ax_attr_is_empty_or_absent(element, kAXDescriptionAttribute);
      if (collect_deadline_or_revoked(deadline_ns)) {
        audit->enumeration_complete = false;
        return;
      }
      CFTypeRef img_children = NULL;
      AXError ch_err = AXUIElementCopyAttributeValue(element, kAXChildrenAttribute, &img_children);
      bool zero_children = false;
      if (ch_err == kAXErrorAttributeUnsupported || ch_err == kAXErrorNoValue) {
        zero_children = true;
      } else if (ch_err == kAXErrorSuccess && img_children != NULL && CFGetTypeID(img_children) == CFArrayGetTypeID()) {
        zero_children = (CFArrayGetCount((CFArrayRef)img_children) == 0);
      }
      if (img_children != NULL) CFRelease(img_children);
      if (collect_deadline_or_revoked(deadline_ns)) {
        audit->enumeration_complete = false;
        return;
      }

      CGRect cue_frame = CGRectZero;
      bool frame_ok = ax_copy_frame_strict(element, &cue_frame);
      if (collect_deadline_or_revoked(deadline_ns)) {
        audit->enumeration_complete = false;
        return;
      }
      if (no_title && no_desc && zero_children && frame_ok) {
        [visual_cues addObject:@{
          @"identifier": identifier,
          @"role": role,
          @"subrole": subrole,
          @"bounds": @{
            @"x": @(cue_frame.origin.x),
            @"y": @(cue_frame.origin.y),
            @"width": @(cue_frame.size.width),
            @"height": @(cue_frame.size.height),
          },
        }];
      } else {
        if (!frame_ok) audit->missing_mask_geometry = true;
        else audit->unknown_child_encountered = true;
        audit->enumeration_complete = false;
      }
    } else {
      audit->unknown_child_encountered = true;
      audit->enumeration_complete = false;
    }
    return;
  }

  if (atomic_load(&g_stop_flag) || atomic_load(&g_ownership_lost_flag) || atomic_load(&g_paused_flag)
      || (deadline_ns > 0 && assist_monotonic_ns() >= deadline_ns)) {
    audit->enumeration_complete = false;
    return;
  }

  bool is_interactive = is_supported_interactive_role(role);
  if (is_interactive) {
    bool enabled = ax_copy_bool(element, kAXEnabledAttribute, true);
    bool focused = ax_copy_bool(element, kAXFocusedAttribute, false);
    CGRect frame = CGRectZero;
    bool frame_ok = ax_copy_frame_strict(element, &frame);
    bool editable_role = is_supported_editable_role(role);
    bool rule_eligible = editable_role && control_matches_allowlist_rules(role, identifier, allowed_roles, allowed_identifiers, allowed_rules_count);
    NSString *observed_edit_revision = nil;
    bool supports_cas = editable_role && control_supports_conditional_write(element, &observed_edit_revision);
    bool supports_std_write = editable_role && !supports_cas && !inside_list_container && control_supports_standard_ax_value_write(element);
    bool editable = editable_role && rule_eligible && (supports_cas || supports_std_write);

    if (collect_visual_audit) {
      if (frame_ok) {
        add_mask_rect_entry(visual_mask_rects, editable_role ? @"editable_field" : @"interactive_control", frame);
      } else {
        audit->missing_mask_geometry = true;
        audit->enumeration_complete = false;
      }
    }

    /* Prefer independently trustworthy static label sources: title UI element, or title only for non-editable controls.
       Withhold AXTitle / AXDescription on AXRow, AXOutlineRow, and AXTabGroup tabs unless matched by sealed ui_allowed_identifiers
       so user note/document titles never leak into observe_app. */
    bool row_or_tab = is_row_or_tab_control(role, inside_tab_group);
    bool allow_row_or_tab_label = row_or_tab && is_identifier_in_list(identifier, ui_allowed_identifiers, ui_allowed_identifiers_count);
    bool is_unidentified_list_row = ([role isEqualToString:@"AXRow"] || [role isEqualToString:@"AXOutlineRow"])
      && identifier.length == 0
      && !allow_row_or_tab_label;
    if (is_unidentified_list_row && !collect_visual_audit) {
      if (audit->unidentified_rows_emitted >= 16) {
        return;
      }
      audit->unidentified_rows_emitted++;
    }
    NSString *static_label = nil;
    if (!row_or_tab || allow_row_or_tab_label) {
      CFTypeRef title_ui_ref = NULL;
      if (AXUIElementCopyAttributeValue(element, kAXTitleUIElementAttribute, &title_ui_ref) == kAXErrorSuccess && title_ui_ref != NULL) {
        if (CFGetTypeID(title_ui_ref) == AXUIElementGetTypeID()) {
          AXUIElementRef label_el = (AXUIElementRef)title_ui_ref;
          AXError lbl_role_err = kAXErrorSuccess;
          AXError lbl_sub_err = kAXErrorSuccess;
          AXError lbl_id_err = kAXErrorSuccess;
          NSString *lbl_role = ax_copy_string_strict(label_el, kAXRoleAttribute, &lbl_role_err) ?: @"";
          NSString *lbl_sub = ax_copy_string_strict(label_el, kAXSubroleAttribute, &lbl_sub_err) ?: @"";
          NSString *lbl_id = ax_copy_string_strict(label_el, kAXIdentifierAttribute, &lbl_id_err) ?: @"";
          if (lbl_role_err == kAXErrorSuccess && ax_optional_string_ok(lbl_sub_err) && ax_optional_string_ok(lbl_id_err)
              && !is_secure_control(lbl_role, lbl_sub, lbl_id)
              && [lbl_role isEqualToString:@"AXStaticText"]
              && !is_dynamic_or_reflected_static_text(lbl_id, lbl_role, lbl_sub)) {
            static_label = ax_copy_string(label_el, kAXValueAttribute);
          }
        }
        CFRelease(title_ui_ref);
      }
      if (!editable_role && (static_label == nil || static_label.length == 0)) {
        static_label = ax_copy_string(element, kAXTitleAttribute);
      }
    }
    /* Never fall back to untrusted kAXDescriptionAttribute or editable kAXTitleAttribute (may carry dynamic/historical user data). */

    bool is_empty = true;
    char value_sha[65] = {0};
    char element_token[48] = {0};
    id checked_obj = nil;
    NSNumber *selected_obj = nil;
    NSNumber *expanded_obj = nil;

    if (editable_role) {
      if (frame_ok) {
        add_mask_rect_entry(mask_rects, @"editable_field", frame);
      }
      /* Read value ONLY when the control is genuinely eligible (in scope, allowlisted, and CAS-capable)! */
      if (editable && allow_edit_value_reads) {
        if (atomic_load(&g_stop_flag) || atomic_load(&g_ownership_lost_flag) || atomic_load(&g_paused_flag)
            || (deadline_ns > 0 && assist_monotonic_ns() >= deadline_ns)) {
          audit->enumeration_complete = false;
          return;
        }
        if (is_secure_control(role, subrole, identifier)) {
          if (out_secure_reads_attempted != NULL) (*out_secure_reads_attempted)++;
          return;
        }
        AXError val_err = kAXErrorSuccess;
        NSString *val = supports_cas
          ? ax_copy_string_strict(element, kAXValueAttribute, &val_err)
          : ax_copy_editable_text_value_strict(element, &val_err);
        if (val_err == kAXErrorSuccess && val != nil) {
          is_empty = (val.length == 0);
          sha256_hex_nsstring(val, value_sha, sizeof(value_sha));
          register_observed_control(
            target_pid,
            proc_start_sec,
            proc_start_usec,
            window_index,
            window_ref,
            element,
            window_title,
            window_doc,
            role,
            identifier,
            static_label ?: @"",
            observed_edit_revision ?: @"",
            supports_cas,
            element_token,
            sizeof(element_token)
          );
        } else {
          is_empty = false;
          value_sha[0] = '\0';
        }
      }
    } else {
      if ([role isEqualToString:@"AXCheckBox"] || [role isEqualToString:@"AXRadioButton"]) {
        int64_t check_val = 0;
        if (ax_copy_int_strict(element, kAXValueAttribute, &check_val)) {
          if (check_val == 0) checked_obj = @NO;
          else if (check_val == 1) checked_obj = @YES;
          else if (check_val == 2) checked_obj = @"mixed";
        }
      }
      if (row_or_tab || [role isEqualToString:@"AXRadioButton"]) {
        bool sel = false;
        if (ax_copy_bool_strict(element, CFSTR("AXSelected"), &sel)) {
          selected_obj = sel ? @YES : @NO;
        } else if (![role isEqualToString:@"AXRow"] && ![role isEqualToString:@"AXOutlineRow"]) {
          int64_t tab_val = 0;
          if (ax_copy_int_strict(element, kAXValueAttribute, &tab_val)) {
            selected_obj = (tab_val == 1) ? @YES : @NO;
          }
        }
      }
      if ([role isEqualToString:@"AXDisclosureTriangle"]) {
        bool exp = false;
        if (ax_copy_bool_strict(element, CFSTR("AXExpanded"), &exp)) {
          expanded_obj = exp ? @YES : @NO;
        } else {
          int64_t disc_val = 0;
          if (ax_copy_int_strict(element, kAXValueAttribute, &disc_val)) {
            expanded_obj = (disc_val == 1) ? @YES : @NO;
          }
        }
      }
      bool menu_guidance_only = [role isEqualToString:@"AXPopUpButton"] || [role isEqualToString:@"AXMenuButton"];
      if (register_ui_controls && enabled && !menu_guidance_only && !is_secure_control(role, subrole, identifier)) {
        register_observed_control(
          target_pid,
          proc_start_sec,
          proc_start_usec,
          window_index,
          window_ref,
          element,
          window_title,
          window_doc,
          role,
          identifier,
          static_label ?: @"",
          @"",
          false,
          element_token,
          sizeof(element_token)
        );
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
      @"conditionalWriteSupported": supports_cas ? @YES : @NO,
      @"isEmpty": is_empty ? @YES : @NO,
      @"bounds": @{
        @"x": @(frame.origin.x),
        @"y": @(frame.origin.y),
        @"width": @(frame.size.width),
        @"height": @(frame.size.height),
      },
    }];
    if (checked_obj != nil) {
      entry[@"checked"] = checked_obj;
    }
    if (selected_obj != nil) {
      entry[@"selected"] = selected_obj;
    }
    if (expanded_obj != nil) {
      entry[@"expanded"] = expanded_obj;
    }
    if (inside_tab_group && row_or_tab) {
      entry[@"insideTabGroup"] = @YES;
    }
    if (editable && allow_edit_value_reads && value_sha[0] != '\0') {
      entry[@"localValueSha256"] = [NSString stringWithUTF8String:value_sha];
    }
    if (element_token[0] != '\0') {
      entry[@"elementToken"] = [NSString stringWithUTF8String:element_token];
    }
    if (editable && allow_edit_value_reads && observed_edit_revision != nil) {
      entry[@"editRevision"] = observed_edit_revision;
    }
    [controls addObject:entry];
    if (is_unidentified_list_row && !collect_visual_audit) {
      return;
    }
  } else if (!is_known_container_role(role)) {
    /* Unclassified role -> never disclose pixels from a window containing unknown elements. */
    audit->unknown_child_encountered = true;
    audit->enumeration_complete = false;
  }

  CFTypeRef children_ref = NULL;
  AXError children_err = AXUIElementCopyAttributeValue(element, kAXChildrenAttribute, &children_ref);
  if (children_err == kAXErrorSuccess && children_ref != NULL) {
    if (CFGetTypeID(children_ref) == CFArrayGetTypeID()) {
      CFArrayRef arr = (CFArrayRef)children_ref;
      CFIndex cnt = CFArrayGetCount(arr);
      if (depth > 0 && !is_interactive && [role isEqualToString:@"AXGroup"] && cnt == 0) {
        /* Empty leaf AXGroup could be a custom-drawn view with unknown visual content. */
        audit->unknown_child_encountered = true;
        audit->enumeration_complete = false;
      }
      bool child_inside_list = inside_list_container
        || [role isEqualToString:@"AXOutline"]
        || [role isEqualToString:@"AXTable"]
        || [role isEqualToString:@"AXList"];
      bool child_inside_tab_group = [role isEqualToString:@"AXTabGroup"];
      for (CFIndex i = 0; i < cnt; i++) {
        if ((int)controls.count >= max_nodes || audit->nodes_visited >= max_visited_nodes) {
          audit->enumeration_complete = false;
          break;
        }
        if (atomic_load(&g_stop_flag) || atomic_load(&g_ownership_lost_flag) || atomic_load(&g_paused_flag)
            || (deadline_ns > 0 && assist_monotonic_ns() >= deadline_ns)) {
          audit->enumeration_complete = false;
          break;
        }
        AXUIElementRef child = (AXUIElementRef)CFArrayGetValueAtIndex(arr, i);
        collect_controls_recursive_impl(
          child,
          window_ref,
          target_pid,
          proc_start_sec,
          proc_start_usec,
          window_index,
          window_title,
          window_doc,
          depth + 1,
          max_nodes,
          allow_edit_value_reads,
          collect_visual_audit,
          register_ui_controls,
          child_inside_list,
          child_inside_tab_group,
          deadline_ns,
          allowed_roles,
          allowed_identifiers,
          allowed_rules_count,
          ui_allowed_identifiers,
          ui_allowed_identifiers_count,
          controls,
          mask_rects,
          visual_cues,
          visual_mask_rects,
          audit,
          out_secure_reads_attempted
        );
      }
    } else {
      audit->enumeration_complete = false;
    }
    CFRelease(children_ref);
  } else if (children_err != kAXErrorAttributeUnsupported && children_err != kAXErrorNoValue) {
    if (children_ref != NULL) CFRelease(children_ref);
    audit->enumeration_complete = false;
  } else if (depth > 0 && !is_interactive && [role isEqualToString:@"AXGroup"]) {
    if (children_ref != NULL) CFRelease(children_ref);
    audit->unknown_child_encountered = true;
    audit->enumeration_complete = false;
  } else if (children_ref != NULL) {
    CFRelease(children_ref);
  }
}

static void collect_controls_recursive_p2(
  AXUIElementRef element,
  AXUIElementRef window_ref,
  int32_t target_pid,
  uint64_t proc_start_sec,
  uint64_t proc_start_usec,
  int window_index,
  NSString *window_title,
  NSString *window_doc,
  int depth,
  int max_nodes,
  bool allow_edit_value_reads,
  bool collect_visual_audit,
  bool register_ui_controls,
  uint64_t deadline_ns,
  const char * const *allowed_roles,
  const char * const *allowed_identifiers,
  size_t allowed_rules_count,
  const char * const *ui_allowed_identifiers,
  size_t ui_allowed_identifiers_count,
  NSMutableArray *controls,
  NSMutableArray *mask_rects,
  NSMutableArray *visual_cues,
  NSMutableArray *visual_mask_rects,
  AssistWindowVisualAudit *audit,
  uint64_t *out_secure_reads_attempted
) {
  collect_controls_recursive_impl(
    element,
    window_ref,
    target_pid,
    proc_start_sec,
    proc_start_usec,
    window_index,
    window_title,
    window_doc,
    depth,
    max_nodes,
    allow_edit_value_reads,
    collect_visual_audit,
    register_ui_controls,
    false,
    false,
    deadline_ns,
    allowed_roles,
    allowed_identifiers,
    allowed_rules_count,
    ui_allowed_identifiers,
    ui_allowed_identifiers_count,
    controls,
    mask_rects,
    visual_cues,
    visual_mask_rects,
    audit,
    out_secure_reads_attempted
  );
}

__attribute__((unused)) static void collect_controls_recursive(
  AXUIElementRef element,
  AXUIElementRef window_ref,
  int32_t target_pid,
  uint64_t proc_start_sec,
  uint64_t proc_start_usec,
  int window_index,
  NSString *window_title,
  NSString *window_doc,
  int depth,
  int max_nodes,
  bool allow_edit_value_reads,
  bool collect_visual_audit,
  uint64_t deadline_ns,
  const char * const *allowed_roles,
  const char * const *allowed_identifiers,
  size_t allowed_rules_count,
  NSMutableArray *controls,
  NSMutableArray *mask_rects,
  NSMutableArray *visual_cues,
  NSMutableArray *visual_mask_rects,
  AssistWindowVisualAudit *audit,
  uint64_t *out_secure_reads_attempted
) {
  collect_controls_recursive_p2(
    element,
    window_ref,
    target_pid,
    proc_start_sec,
    proc_start_usec,
    window_index,
    window_title,
    window_doc,
    depth,
    max_nodes,
    allow_edit_value_reads,
    collect_visual_audit,
    false,
    deadline_ns,
    allowed_roles,
    allowed_identifiers,
    allowed_rules_count,
    NULL,
    0,
    controls,
    mask_rects,
    visual_cues,
    visual_mask_rects,
    audit,
    out_secure_reads_attempted
  );
}

static bool is_skipped_top_menubar_title(NSString *title) {
  if (title == nil || title.length == 0) return true;
  return [title isEqualToString:@"Apple"]
    || [title isEqualToString:@"Services"]
    || [title isEqualToString:@"服务"]
    || [title isEqualToString:@"Window"]
    || [title isEqualToString:@"窗口"]
    || [title isEqualToString:@"Help"]
    || [title isEqualToString:@"帮助"];
}

static void collect_app_menubar_controls(
  AXUIElementRef app,
  AXUIElementRef win_ref,
  int32_t target_pid,
  uint64_t proc_start_sec,
  uint64_t proc_start_usec,
  int window_index,
  NSString *window_title,
  NSString *window_doc,
  CGRect window_bounds,
  int max_nodes,
  bool register_ui_controls,
  uint64_t deadline_ns,
  NSMutableArray *controls
) {
  if (app == NULL || win_ref == NULL || controls == nil || (int)controls.count >= max_nodes) return;
  CFTypeRef mb_ref = NULL;
  if (AXUIElementCopyAttributeValue(app, kAXMenuBarAttribute, &mb_ref) != kAXErrorSuccess
      || mb_ref == NULL
      || CFGetTypeID(mb_ref) != AXUIElementGetTypeID()) {
    if (mb_ref != NULL) CFRelease(mb_ref);
    return;
  }
  AXUIElementRef menubar = (AXUIElementRef)mb_ref;
  CFTypeRef bar_items_ref = NULL;
  if (AXUIElementCopyAttributeValue(menubar, kAXChildrenAttribute, &bar_items_ref) != kAXErrorSuccess
      || bar_items_ref == NULL
      || CFGetTypeID(bar_items_ref) != CFArrayGetTypeID()) {
    if (bar_items_ref != NULL) CFRelease(bar_items_ref);
    CFRelease(menubar);
    return;
  }
  CFArrayRef bar_items = (CFArrayRef)bar_items_ref;
  CFIndex bar_count = CFArrayGetCount(bar_items);
  /* Start at index 1 to skip the system Apple menu at index 0. */
  for (CFIndex b = 1; b < bar_count; b++) {
    if ((int)controls.count >= max_nodes || collect_deadline_or_revoked(deadline_ns)) break;
    AXUIElementRef bar_item = (AXUIElementRef)CFArrayGetValueAtIndex(bar_items, b);
    NSString *bar_title = ax_copy_string(bar_item, kAXTitleAttribute) ?: @"";
    if (is_skipped_top_menubar_title(bar_title)) continue;
    CGRect bar_frame = CGRectZero;
    if (!ax_copy_frame_strict(bar_item, &bar_frame)) {
      bar_frame = CGRectMake(window_bounds.origin.x, window_bounds.origin.y, 80.0, 24.0);
    }

    CFTypeRef sub_children_ref = NULL;
    if (AXUIElementCopyAttributeValue(bar_item, kAXChildrenAttribute, &sub_children_ref) != kAXErrorSuccess
        || sub_children_ref == NULL
        || CFGetTypeID(sub_children_ref) != CFArrayGetTypeID()) {
      if (sub_children_ref != NULL) CFRelease(sub_children_ref);
      continue;
    }
    CFArrayRef sub_children = (CFArrayRef)sub_children_ref;
    if (CFArrayGetCount(sub_children) <= 0) {
      CFRelease(sub_children_ref);
      continue;
    }
    AXUIElementRef menu_el = (AXUIElementRef)CFArrayGetValueAtIndex(sub_children, 0);
    NSString *menu_role = ax_copy_string(menu_el, kAXRoleAttribute) ?: @"";
    if (![menu_role isEqualToString:@"AXMenu"]) {
      CFRelease(sub_children_ref);
      continue;
    }

    CFTypeRef items_ref = NULL;
    if (AXUIElementCopyAttributeValue(menu_el, kAXChildrenAttribute, &items_ref) == kAXErrorSuccess
        && items_ref != NULL
        && CFGetTypeID(items_ref) == CFArrayGetTypeID()) {
      CFArrayRef items = (CFArrayRef)items_ref;
      CFIndex item_count = CFArrayGetCount(items);
      for (CFIndex m = 0; m < item_count; m++) {
        if ((int)controls.count >= max_nodes || collect_deadline_or_revoked(deadline_ns)) break;
        AXUIElementRef item_el = (AXUIElementRef)CFArrayGetValueAtIndex(items, m);
        NSString *item_role = ax_copy_string(item_el, kAXRoleAttribute) ?: @"";
        if (![item_role isEqualToString:@"AXMenuItem"]) continue;
        NSString *item_title = ax_copy_string(item_el, kAXTitleAttribute) ?: @"";
        if (item_title.length == 0) continue;
        bool item_enabled = ax_copy_bool(item_el, kAXEnabledAttribute, true);
        if (!item_enabled) continue;

        /* Skip submenu containers (including Open Recent / Services) so no dynamic user-file lists enter observe_app. */
        bool has_submenu = false;
        CFTypeRef item_kids_ref = NULL;
        if (AXUIElementCopyAttributeValue(item_el, kAXChildrenAttribute, &item_kids_ref) == kAXErrorSuccess
            && item_kids_ref != NULL) {
          if (CFGetTypeID(item_kids_ref) == CFArrayGetTypeID() && CFArrayGetCount((CFArrayRef)item_kids_ref) > 0) {
            has_submenu = true;
          }
          CFRelease(item_kids_ref);
        }
        if (has_submenu) continue;

        NSString *subrole = ax_copy_string(item_el, kAXSubroleAttribute) ?: @"";
        NSString *ident = [NSString stringWithFormat:@"menubar:%@>%@", bar_title, item_title];
        if (is_secure_control(item_role, subrole, ident)) continue;
        NSString *label = [NSString stringWithFormat:@"%@ > %@", bar_title, item_title];

        char element_token[48] = {0};
        if (register_ui_controls) {
          register_observed_control(
            target_pid,
            proc_start_sec,
            proc_start_usec,
            window_index,
            win_ref,
            item_el,
            window_title,
            window_doc,
            @"AXMenuItem",
            ident,
            label,
            @"",
            false,
            element_token,
            sizeof(element_token)
          );
        }
        NSMutableDictionary *entry = [NSMutableDictionary dictionaryWithDictionary:@{
          @"windowIndex": @(window_index),
          @"role": @"AXMenuItem",
          @"identifier": ident,
          @"staticLabel": label,
          @"enabled": @YES,
          @"focused": @NO,
          @"editable": @NO,
          @"conditionalWriteSupported": @NO,
          @"isEmpty": @YES,
          @"bounds": @{
            @"x": @(bar_frame.origin.x),
            @"y": @(bar_frame.origin.y),
            @"width": @(bar_frame.size.width),
            @"height": @(bar_frame.size.height),
          },
        }];
        if (element_token[0] != '\0') {
          entry[@"elementToken"] = [NSString stringWithUTF8String:element_token];
        }
        [controls addObject:entry];
      }
      CFRelease(items_ref);
    } else if (items_ref != NULL) {
      CFRelease(items_ref);
    }
    CFRelease(sub_children_ref);
  }
  CFRelease(bar_items_ref);
  CFRelease(menubar);
}

static bool ax_menubar_contains_exact_element(
  AXUIElementRef app,
  AXUIElementRef needle,
  NSString *__autoreleasing *out_composite_id,
  NSString *__autoreleasing *out_composite_label,
  CGRect *out_bar_frame
) {
  if (app == NULL || needle == NULL) return false;
  CFTypeRef mb_ref = NULL;
  if (AXUIElementCopyAttributeValue(app, kAXMenuBarAttribute, &mb_ref) != kAXErrorSuccess
      || mb_ref == NULL
      || CFGetTypeID(mb_ref) != AXUIElementGetTypeID()) {
    if (mb_ref != NULL) CFRelease(mb_ref);
    return false;
  }
  AXUIElementRef menubar = (AXUIElementRef)mb_ref;
  CFTypeRef bar_items_ref = NULL;
  bool found = false;
  if (AXUIElementCopyAttributeValue(menubar, kAXChildrenAttribute, &bar_items_ref) == kAXErrorSuccess
      && bar_items_ref != NULL
      && CFGetTypeID(bar_items_ref) == CFArrayGetTypeID()) {
    CFArrayRef bar_items = (CFArrayRef)bar_items_ref;
    CFIndex bar_count = CFArrayGetCount(bar_items);
    for (CFIndex b = 1; b < bar_count && !found; b++) {
      AXUIElementRef bar_item = (AXUIElementRef)CFArrayGetValueAtIndex(bar_items, b);
      NSString *bar_title = ax_copy_string(bar_item, kAXTitleAttribute) ?: @"";
      if (is_skipped_top_menubar_title(bar_title)) continue;
      CFTypeRef sub_children_ref = NULL;
      if (AXUIElementCopyAttributeValue(bar_item, kAXChildrenAttribute, &sub_children_ref) != kAXErrorSuccess
          || sub_children_ref == NULL
          || CFGetTypeID(sub_children_ref) != CFArrayGetTypeID()) {
        if (sub_children_ref != NULL) CFRelease(sub_children_ref);
        continue;
      }
      CFArrayRef sub_children = (CFArrayRef)sub_children_ref;
      if (CFArrayGetCount(sub_children) > 0) {
        AXUIElementRef menu_el = (AXUIElementRef)CFArrayGetValueAtIndex(sub_children, 0);
        CFTypeRef items_ref = NULL;
        if (AXUIElementCopyAttributeValue(menu_el, kAXChildrenAttribute, &items_ref) == kAXErrorSuccess
            && items_ref != NULL
            && CFGetTypeID(items_ref) == CFArrayGetTypeID()) {
          CFArrayRef items = (CFArrayRef)items_ref;
          CFIndex item_count = CFArrayGetCount(items);
          for (CFIndex m = 0; m < item_count; m++) {
            AXUIElementRef item_el = (AXUIElementRef)CFArrayGetValueAtIndex(items, m);
            if (CFEqual(item_el, needle)) {
              NSString *item_title = ax_copy_string(item_el, kAXTitleAttribute) ?: @"";
              if (out_composite_id != NULL) {
                *out_composite_id = [NSString stringWithFormat:@"menubar:%@>%@", bar_title, item_title];
              }
              if (out_composite_label != NULL) {
                *out_composite_label = [NSString stringWithFormat:@"%@ > %@", bar_title, item_title];
              }
              if (out_bar_frame != NULL) {
                CGRect bf = CGRectZero;
                if (ax_copy_frame_strict(bar_item, &bf)) {
                  *out_bar_frame = bf;
                }
              }
              found = true;
              break;
            }
          }
          CFRelease(items_ref);
        } else if (items_ref != NULL) {
          CFRelease(items_ref);
        }
      }
      CFRelease(sub_children_ref);
    }
    CFRelease(bar_items_ref);
  } else if (bar_items_ref != NULL) {
    CFRelease(bar_items_ref);
  }
  CFRelease(menubar);
  return found;
}

static void find_matching_menubar_control(
  AXUIElementRef app,
  NSString *target_id,
  NSString *target_title,
  int *io_count,
  AXUIElementRef *out_match
) {
  if (app == NULL || io_count == NULL) return;
  CFTypeRef mb_ref = NULL;
  if (AXUIElementCopyAttributeValue(app, kAXMenuBarAttribute, &mb_ref) != kAXErrorSuccess
      || mb_ref == NULL
      || CFGetTypeID(mb_ref) != AXUIElementGetTypeID()) {
    if (mb_ref != NULL) CFRelease(mb_ref);
    return;
  }
  AXUIElementRef menubar = (AXUIElementRef)mb_ref;
  CFTypeRef bar_items_ref = NULL;
  if (AXUIElementCopyAttributeValue(menubar, kAXChildrenAttribute, &bar_items_ref) == kAXErrorSuccess
      && bar_items_ref != NULL
      && CFGetTypeID(bar_items_ref) == CFArrayGetTypeID()) {
    CFArrayRef bar_items = (CFArrayRef)bar_items_ref;
    CFIndex bar_count = CFArrayGetCount(bar_items);
    for (CFIndex b = 1; b < bar_count; b++) {
      AXUIElementRef bar_item = (AXUIElementRef)CFArrayGetValueAtIndex(bar_items, b);
      NSString *bar_title = ax_copy_string(bar_item, kAXTitleAttribute) ?: @"";
      if (is_skipped_top_menubar_title(bar_title)) continue;
      CFTypeRef sub_children_ref = NULL;
      if (AXUIElementCopyAttributeValue(bar_item, kAXChildrenAttribute, &sub_children_ref) != kAXErrorSuccess
          || sub_children_ref == NULL
          || CFGetTypeID(sub_children_ref) != CFArrayGetTypeID()) {
        if (sub_children_ref != NULL) CFRelease(sub_children_ref);
        continue;
      }
      CFArrayRef sub_children = (CFArrayRef)sub_children_ref;
      if (CFArrayGetCount(sub_children) > 0) {
        AXUIElementRef menu_el = (AXUIElementRef)CFArrayGetValueAtIndex(sub_children, 0);
        CFTypeRef items_ref = NULL;
        if (AXUIElementCopyAttributeValue(menu_el, kAXChildrenAttribute, &items_ref) == kAXErrorSuccess
            && items_ref != NULL
            && CFGetTypeID(items_ref) == CFArrayGetTypeID()) {
          CFArrayRef items = (CFArrayRef)items_ref;
          CFIndex item_count = CFArrayGetCount(items);
          for (CFIndex m = 0; m < item_count; m++) {
            AXUIElementRef item_el = (AXUIElementRef)CFArrayGetValueAtIndex(items, m);
            NSString *item_title = ax_copy_string(item_el, kAXTitleAttribute) ?: @"";
            if (item_title.length == 0) continue;
            NSString *ident = [NSString stringWithFormat:@"menubar:%@>%@", bar_title, item_title];
            NSString *label = [NSString stringWithFormat:@"%@ > %@", bar_title, item_title];
            bool id_match = (target_id.length > 0 && [ident isEqualToString:target_id]);
            bool title_match = (target_title.length > 0 && ([label isEqualToString:target_title] || [item_title isEqualToString:target_title]));
            if (id_match || (target_id.length == 0 && title_match)) {
              (*io_count)++;
              if (*io_count == 1 && out_match != NULL) {
                *out_match = (AXUIElementRef)CFRetain(item_el);
              }
            }
          }
          CFRelease(items_ref);
        } else if (items_ref != NULL) {
          CFRelease(items_ref);
        }
      }
      CFRelease(sub_children_ref);
    }
    CFRelease(bar_items_ref);
  } else if (bar_items_ref != NULL) {
    CFRelease(bar_items_ref);
  }
  CFRelease(menubar);
}

char *assist_collect_app_controls_scoped_visual_p2_json(
  int32_t target_pid,
  int32_t ax_timeout_ms,
  int32_t max_nodes,
  bool allow_edit_value_reads,
  bool collect_visual_audit,
  bool register_ui_controls,
  uint64_t deadline_ns,
  const char * const *allowed_documents,
  size_t allowed_documents_count,
  const char * const *allowed_roles,
  const char * const *allowed_identifiers,
  size_t allowed_rules_count,
  const char * const *ui_allowed_identifiers,
  size_t ui_allowed_identifiers_count,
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

    AssistProcessInfo proc_info;
    memset(&proc_info, 0, sizeof(proc_info));
    if (!assist_get_process_info(target_pid, &proc_info)) {
      return json_object_to_cstr(@{
        @"ok": @NO,
        @"error": @"target_process_unavailable",
        @"windows": @[],
      });
    }

    pthread_mutex_lock(&g_obs_registry_mutex);
    clear_observed_controls_locked();
    g_obs_generation++;
    pthread_mutex_unlock(&g_obs_registry_mutex);

    AXUIElementRef app = AXUIElementCreateApplication(target_pid);
    int32_t eff_timeout_ms = ax_timeout_ms > 0 ? ax_timeout_ms : 1000;
    if (deadline_ns > 0) {
      uint64_t now_ns = assist_monotonic_ns();
      if (now_ns >= deadline_ns) {
        CFRelease(app);
        return json_object_to_cstr(@{
          @"ok": @NO,
          @"error": @"observation_deadline_exceeded",
          @"windows": @[],
        });
      }
      int64_t rem_ms = (int64_t)((deadline_ns - now_ns) / 1000000ULL);
      if (rem_ms < eff_timeout_ms) eff_timeout_ms = (int32_t)(rem_ms > 0 ? rem_ms : 1);
    }
    AXUIElementSetMessagingTimeout(app, (float)eff_timeout_ms / 1000.0f);

    CFTypeRef windows_ref = NULL;
    AXError err = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute, &windows_ref);
    NSMutableArray *windows_out = [NSMutableArray array];
    bool all_windows_visual_complete = collect_visual_audit && (err == kAXErrorSuccess);

    if (err == kAXErrorSuccess && windows_ref != NULL && CFGetTypeID(windows_ref) == CFArrayGetTypeID()) {
      CFArrayRef win_arr = (CFArrayRef)windows_ref;
      CFIndex win_count = CFArrayGetCount(win_arr);
      for (CFIndex w = 0; w < win_count; w++) {
        if (collect_deadline_or_revoked(deadline_ns)) {
          all_windows_visual_complete = false;
          break;
        }
        AXUIElementRef win = (AXUIElementRef)CFArrayGetValueAtIndex(win_arr, w);
        /* Classification-first window filter: distinguish confirmed exclusions from unreadable/unresolved windows. */
        AXError sub_err = kAXErrorSuccess;
        NSString *win_subrole = ax_copy_string_strict(win, kAXSubroleAttribute, &sub_err);
        if (!ax_optional_string_ok(sub_err)) {
          all_windows_visual_complete = false;
          continue;
        }
        if (win_subrole != nil && win_subrole.length > 0 && ![win_subrole isEqualToString:@"AXStandardWindow"]) {
          /* Confirmed non-standard window exclusion. */
          continue;
        }
        if (collect_deadline_or_revoked(deadline_ns)) {
          all_windows_visual_complete = false;
          break;
        }
        bool minimized = false;
        AXError min_err = kAXErrorSuccess;
        bool min_ok = ax_copy_bool_strict_err(win, kAXMinimizedAttribute, &minimized, &min_err);
        if (!ax_optional_string_ok(min_err)) {
          all_windows_visual_complete = false;
          continue;
        }
        if (min_ok && minimized) {
          /* Confirmed minimized window exclusion. */
          continue;
        }
        if (collect_deadline_or_revoked(deadline_ns)) {
          all_windows_visual_complete = false;
          break;
        }
        AXError doc_err = kAXErrorSuccess;
        NSString *raw_doc = ax_copy_string_strict(win, kAXDocumentAttribute, &doc_err);
        if (!ax_optional_string_ok(doc_err)) {
          /* Unreadable document identity cannot confirm exclusion; taint visual audit completeness. */
          all_windows_visual_complete = false;
          continue;
        }
        NSString *doc = effective_window_document_identity(target_pid, win, raw_doc) ?: @"";
        if (!document_matches_scope(doc, allowed_documents, allowed_documents_count)) {
          /* Confirmed out-of-scope document exclusion with ZERO child traversal and ZERO value reads! */
          continue;
        }
        if (collect_deadline_or_revoked(deadline_ns)) {
          all_windows_visual_complete = false;
          break;
        }
        AXError title_err = kAXErrorSuccess;
        NSString *title = ax_copy_string_strict(win, kAXTitleAttribute, &title_err);
        if (!ax_optional_string_ok(title_err)) {
          all_windows_visual_complete = false;
        }
        if (title == nil) title = @"";
        CGRect frame = CGRectZero;
        if (!ax_copy_frame_strict(win, &frame)) {
          /* In-scope window with unreadable frame cannot establish visual completeness. */
          all_windows_visual_complete = false;
          continue;
        }
        uint32_t cg_win_id = collect_visual_audit ? ax_window_cg_id(win) : 0;
        if (collect_visual_audit && cg_win_id == 0) {
          all_windows_visual_complete = false;
        }

        NSString *layout_rev_pre = nil;
        if (collect_visual_audit) {
          if (collect_deadline_or_revoked(deadline_ns)) {
            all_windows_visual_complete = false;
            break;
          }
          layout_rev_pre = read_layout_revision_strict(win);
        }

        bool sheets_err = false;
        bool has_sheets = collect_visual_audit ? ax_window_has_sheets(win, &sheets_err) : false;
        AssistWindowVisualAudit audit;
        memset(&audit, 0, sizeof(audit));
        audit.enumeration_complete = collect_visual_audit
          && !(has_sheets || sheets_err)
          && (cg_win_id != 0)
          && (layout_rev_pre != nil)
          && ax_optional_string_ok(title_err);
        audit.has_sheets_or_overlays = (has_sheets || sheets_err);
        audit.window_bounds = frame;

        NSMutableArray *controls = [NSMutableArray array];
        NSMutableArray *mask_rects = [NSMutableArray array];
        NSMutableArray *visual_cues = [NSMutableArray array];
        NSMutableArray *visual_mask_rects = [NSMutableArray array];
        collect_controls_recursive_p2(
          win,
          win,
          target_pid,
          proc_info.start_sec,
          proc_info.start_usec,
          (int)w,
          title,
          doc,
          0,
          max_nodes,
          allow_edit_value_reads,
          collect_visual_audit,
          register_ui_controls,
          deadline_ns,
          allowed_roles,
          allowed_identifiers,
          allowed_rules_count,
          ui_allowed_identifiers,
          ui_allowed_identifiers_count,
          controls,
          mask_rects,
          visual_cues,
          visual_mask_rects,
          &audit,
          out_secure_reads_attempted
        );
        if (windows_out.count == 0) {
          collect_app_menubar_controls(
            app,
            win,
            target_pid,
            proc_info.start_sec,
            proc_info.start_usec,
            (int)w,
            title,
            doc,
            frame,
            max_nodes,
            register_ui_controls,
            deadline_ns,
            controls
          );
        }
        if (atomic_load(&g_stop_flag) || atomic_load(&g_ownership_lost_flag) || atomic_load(&g_paused_flag)) {
          all_windows_visual_complete = false;
          break;
        }

        char layout_digest[65] = {0};
        NSString *final_layout_rev = @"";
        if (collect_visual_audit) {
          if (collect_deadline_or_revoked(deadline_ns)) {
            audit.enumeration_complete = false;
          } else {
            NSString *layout_rev_post = read_layout_revision_strict(win);
            if (layout_rev_pre == nil || layout_rev_post == nil || ![layout_rev_pre isEqualToString:layout_rev_post]) {
              audit.enumeration_complete = false;
            } else {
              final_layout_rev = layout_rev_post;
            }
          }
          if (!audit.enumeration_complete
              || audit.unknown_child_encountered
              || audit.missing_mask_geometry
              || audit.has_sheets_or_overlays
              || final_layout_rev.length == 0
              || !compute_window_layout_digest(cg_win_id, title, doc, final_layout_rev, frame, &audit, visual_cues, visual_mask_rects, layout_digest, sizeof(layout_digest))) {
            audit.enumeration_complete = false;
            all_windows_visual_complete = false;
            layout_digest[0] = '\0';
            final_layout_rev = @"";
          }
          if (!register_observed_window(
            target_pid,
            proc_info.start_sec,
            proc_info.start_usec,
            (int32_t)w,
            cg_win_id,
            win,
            title,
            doc,
            layout_digest,
            final_layout_rev.UTF8String,
            frame
          )) {
            audit.enumeration_complete = false;
            all_windows_visual_complete = false;
            layout_digest[0] = '\0';
            final_layout_rev = @"";
          }
        }

        NSMutableDictionary *winEntry = [NSMutableDictionary dictionaryWithDictionary:@{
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
        if (collect_visual_audit) {
          winEntry[@"_visualAudit"] = @{
            @"cgWindowId": @(cg_win_id),
            @"enumerationComplete": audit.enumeration_complete ? @YES : @NO,
            @"unknownChildEncountered": audit.unknown_child_encountered ? @YES : @NO,
            @"missingMaskGeometry": audit.missing_mask_geometry ? @YES : @NO,
            @"hasSheetsOrOverlays": audit.has_sheets_or_overlays ? @YES : @NO,
            @"layoutDigest": [NSString stringWithUTF8String:layout_digest],
            @"layoutRevision": final_layout_rev,
            @"visualCues": visual_cues,
            @"visualMaskRects": visual_mask_rects,
          };
        }
        [windows_out addObject:winEntry];
      }
      CFRelease(windows_ref);
    } else {
      all_windows_visual_complete = false;
      if (windows_ref != NULL) CFRelease(windows_ref);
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
    NSMutableDictionary *rootObj = [NSMutableDictionary dictionaryWithDictionary:@{
      @"ok": (err == kAXErrorSuccess) ? @YES : @NO,
      @"pid": @(target_pid),
      @"secureReadsAttempted": @(measured_secure_reads),
      @"windows": windows_out,
    }];
    if (collect_visual_audit) {
      rootObj[@"_visualScopeComplete"] = all_windows_visual_complete ? @YES : @NO;
    }
    return json_object_to_cstr(rootObj);
  }
}

char *assist_collect_app_controls_scoped_visual_json(
  int32_t target_pid,
  int32_t ax_timeout_ms,
  int32_t max_nodes,
  bool allow_edit_value_reads,
  bool collect_visual_audit,
  uint64_t deadline_ns,
  const char * const *allowed_documents,
  size_t allowed_documents_count,
  const char * const *allowed_roles,
  const char * const *allowed_identifiers,
  size_t allowed_rules_count,
  uint64_t *out_secure_reads_attempted
) {
  return assist_collect_app_controls_scoped_visual_p2_json(
    target_pid,
    ax_timeout_ms,
    max_nodes,
    allow_edit_value_reads,
    collect_visual_audit,
    false,
    deadline_ns,
    allowed_documents,
    allowed_documents_count,
    allowed_roles,
    allowed_identifiers,
    allowed_rules_count,
    NULL,
    0,
    out_secure_reads_attempted
  );
}

char *assist_collect_app_controls_scoped_json(
  int32_t target_pid,
  int32_t ax_timeout_ms,
  int32_t max_nodes,
  bool allow_edit_value_reads,
  const char * const *allowed_documents,
  size_t allowed_documents_count,
  const char * const *allowed_roles,
  const char * const *allowed_identifiers,
  size_t allowed_rules_count,
  uint64_t *out_secure_reads_attempted
) {
  return assist_collect_app_controls_scoped_visual_json(
    target_pid,
    ax_timeout_ms,
    max_nodes,
    allow_edit_value_reads,
    false,
    0,
    allowed_documents,
    allowed_documents_count,
    allowed_roles,
    allowed_identifiers,
    allowed_rules_count,
    out_secure_reads_attempted
  );
}

char *assist_collect_app_controls_json(
  int32_t target_pid,
  int32_t ax_timeout_ms,
  int32_t max_nodes,
  uint64_t *out_secure_reads_attempted
) {
  return assist_collect_app_controls_scoped_json(
    target_pid,
    ax_timeout_ms,
    max_nodes,
    true,
    NULL,
    0,
    NULL,
    NULL,
    0,
    out_secure_reads_attempted
  );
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
  int32_t target_pid,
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
  NSString *raw_actual_doc = ax_copy_string(candidate, kAXDocumentAttribute);
  NSString *actual_doc = effective_window_document_identity(target_pid, candidate, raw_actual_doc) ?: @"";
  if (exp_title.length > 0 && ![actual_title isEqualToString:exp_title]) {
    snprintf(out_err, out_err_len, "window identity/order changed (title mismatch)");
    return NULL;
  }
  NSString *canon_actual_doc = canonicalize_document_identity(actual_doc);
  NSString *canon_exp_doc = canonicalize_document_identity(exp_doc);
  if (canon_actual_doc == nil || canon_exp_doc == nil || ![canon_actual_doc isEqualToString:canon_exp_doc]) {
    snprintf(out_err, out_err_len, "window identity/order changed (canonical document mismatch)");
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

static bool ax_tree_contains_exact_element(AXUIElementRef root, AXUIElementRef target, int depth) {
  if (root == NULL || target == NULL || depth > 16) return false;
  if (CFEqual(root, target)) return true;
  NSString *ident = ax_copy_string(root, kAXIdentifierAttribute) ?: @"";
  if (ident.length == 0) {
    NSString *role = ax_copy_string(root, kAXRoleAttribute) ?: @"";
    if ([role isEqualToString:@"AXRow"] || [role isEqualToString:@"AXOutlineRow"]) {
      return false;
    }
  }
  CFTypeRef children_ref = NULL;
  if (AXUIElementCopyAttributeValue(root, kAXChildrenAttribute, &children_ref) == kAXErrorSuccess && children_ref != NULL) {
    bool found = false;
    if (CFGetTypeID(children_ref) == CFArrayGetTypeID()) {
      CFArrayRef arr = (CFArrayRef)children_ref;
      CFIndex cnt = CFArrayGetCount(arr);
      for (CFIndex i = 0; i < cnt; i++) {
        AXUIElementRef child = (AXUIElementRef)CFArrayGetValueAtIndex(arr, i);
        if (ax_tree_contains_exact_element(child, target, depth + 1)) {
          found = true;
          break;
        }
      }
    }
    CFRelease(children_ref);
    return found;
  }
  return false;
}

static bool lookup_observed_control(
  const char *element_token,
  int32_t target_pid,
  int32_t window_index,
  const char *expected_window_title,
  const char *expected_document,
  const char *control_identifier,
  AssistObservedControlEntry *out_copy
) {
  pthread_mutex_lock(&g_obs_registry_mutex);
  int match_idx = -1;
  int match_count = 0;
  for (size_t i = 0; i < g_obs_registry_count; i++) {
    AssistObservedControlEntry *e = &g_obs_registry[i];
    if (e->pid != target_pid) continue;
    if (element_token != NULL && element_token[0] != '\0') {
      if (strcmp(e->token, element_token) == 0) {
        match_idx = (int)i;
        match_count = 1;
        break;
      }
      continue;
    }
    if (e->window_index != window_index) continue;
    if (expected_window_title != NULL && expected_window_title[0] != '\0'
        && strcmp(e->window_title, expected_window_title) != 0) continue;
    if ((expected_document != NULL && expected_document[0] != '\0') || e->document[0] != '\0') {
      const char *ed = expected_document != NULL ? expected_document : "";
      if (strcmp(e->document, ed) != 0) continue;
    }
    if (control_identifier != NULL && control_identifier[0] != '\0'
        && strcmp(e->identifier, control_identifier) != 0) continue;
    match_idx = (int)i;
    match_count++;
  }
  if (match_count == 1 && match_idx >= 0) {
    *out_copy = g_obs_registry[match_idx];
    out_copy->window_ref = (AXUIElementRef)CFRetain(out_copy->window_ref);
    out_copy->control_ref = (AXUIElementRef)CFRetain(out_copy->control_ref);
    pthread_mutex_unlock(&g_obs_registry_mutex);
    return true;
  }
  pthread_mutex_unlock(&g_obs_registry_mutex);
  return false;
}

AssistEditOutcome assist_execute_background_edit_with_token(
  int32_t target_pid,
  const char *element_token,
  const char *control_identifier,
  const char *control_title,
  int32_t window_index,
  const char *expected_window_title,
  const char *expected_document,
  const char *expected_prev_sha256,
  const char *expected_edit_revision,
  const char * const *allowed_documents,
  size_t allowed_documents_count,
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
  (void)control_title;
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

    /* 1. Require a registered AX object reference from the latest valid observation! */
    AssistObservedControlEntry reg;
    memset(&reg, 0, sizeof(reg));
    if (!lookup_observed_control(
      element_token,
      target_pid,
      window_index,
      expected_window_title,
      expected_document,
      control_identifier,
      &reg
    )) {
      snprintf(out_detail, out_detail_len, "control was not observed with write support in latest observation");
      outcome = ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }
    if (!is_supported_editable_role([NSString stringWithUTF8String:reg.role])) {
      CFRelease(reg.window_ref);
      CFRelease(reg.control_ref);
      snprintf(out_detail, out_detail_len, "registered control token is not an editable text field");
      outcome = ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    /* 2. Revalidate live target process PID + start time! */
    AssistProcessInfo live_proc;
    memset(&live_proc, 0, sizeof(live_proc));
    if (!assist_get_process_info(target_pid, &live_proc)
        || live_proc.start_sec != reg.proc_start_sec
        || live_proc.start_usec != reg.proc_start_usec) {
      CFRelease(reg.window_ref);
      CFRelease(reg.control_ref);
      snprintf(out_detail, out_detail_len, "target process instance changed before submission");
      outcome = ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    NSString *reg_rev = nil;
    int64_t expected_inc = 0;
    int64_t expected_manual_ver = 0;
    if (reg.supports_conditional_write) {
      if (reg.edit_revision[0] == '\0') {
        CFRelease(reg.window_ref);
        CFRelease(reg.control_ref);
        snprintf(out_detail, out_detail_len, "registered control lacks conditional edit revision");
        outcome = ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
        goto cleanup;
      }
      reg_rev = [NSString stringWithUTF8String:reg.edit_revision];
      if (!parse_edit_revision(reg_rev, &expected_inc, &expected_manual_ver)) {
        CFRelease(reg.window_ref);
        CFRelease(reg.control_ref);
        snprintf(out_detail, out_detail_len, "registered control has invalid edit revision");
        outcome = ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
        goto cleanup;
      }
      if (expected_edit_revision != NULL && expected_edit_revision[0] != '\0'
          && strcmp(reg.edit_revision, expected_edit_revision) != 0) {
        CFRelease(reg.window_ref);
        CFRelease(reg.control_ref);
        snprintf(out_detail, out_detail_len, "expected edit revision does not match observed control revision");
        outcome = ASSIST_EDIT_REFUSED_VALUE_CHANGED;
        goto cleanup;
      }
    }

    NSString *reg_doc = [NSString stringWithUTF8String:reg.document];
    if (!document_matches_scope(reg_doc, allowed_documents, allowed_documents_count)) {
      CFRelease(reg.window_ref);
      CFRelease(reg.control_ref);
      snprintf(out_detail, out_detail_len, "target document is outside authenticated canonical allowedDocuments scope");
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
      CFRelease(reg.window_ref);
      CFRelease(reg.control_ref);
      snprintf(out_detail, out_detail_len, "failed to access target app windows (AXError %d)", (int)err);
      outcome = ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    /* 3. Revalidate EXACT window AX object identity (CFEqual) + title + canonical document + allowedDocuments scope! */
    CFArrayRef win_arr = (CFArrayRef)windows_ref;
    AXUIElementRef win = resolve_exact_window(target_pid, win_arr, window_index, expected_window_title, expected_document, out_detail, out_detail_len);
    CFRelease(windows_ref);
    if (win == NULL || !CFEqual(win, reg.window_ref)) {
      bool had_win = (win != NULL);
      if (win != NULL) CFRelease(win);
      CFRelease(app);
      CFRelease(reg.window_ref);
      CFRelease(reg.control_ref);
      if (had_win) snprintf(out_detail, out_detail_len, "target window AX object identity changed");
      outcome = ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }
    NSString *raw_live_win_doc = ax_copy_string(win, kAXDocumentAttribute);
    NSString *live_win_doc = effective_window_document_identity(target_pid, win, raw_live_win_doc) ?: @"";
    if (!document_matches_scope(live_win_doc, allowed_documents, allowed_documents_count)) {
      CFRelease(win);
      CFRelease(app);
      CFRelease(reg.window_ref);
      CFRelease(reg.control_ref);
      snprintf(out_detail, out_detail_len, "live window document is outside canonical allowedDocuments scope");
      outcome = ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    /* 4. Revalidate EXACT control AX object identity (CFEqual) inside that exact live window!
          Rejects in-place replaced controls even when identifier, title, and document match! */
    bool exact_control_present = ax_tree_contains_exact_element(win, reg.control_ref, 0);
    CFRelease(win);
    if (!exact_control_present) {
      CFRelease(app);
      CFRelease(reg.window_ref);
      CFRelease(reg.control_ref);
      snprintf(out_detail, out_detail_len, "target AX element identity changed (control replaced or removed)");
      outcome = ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    AXUIElementRef control = (AXUIElementRef)CFRetain(reg.control_ref);
    bool use_cas_write = reg.supports_conditional_write;
    CFRelease(reg.window_ref);
    CFRelease(reg.control_ref);

    AXUIElementSetMessagingTimeout(control, (float)ax_timeout_ms / 1000.0f);

    /* Re-verify non-secure + live write eligibility BEFORE reading value or submitting! */
    NSString *live_role = ax_copy_string(control, kAXRoleAttribute) ?: @"";
    NSString *live_subrole = ax_copy_string(control, kAXSubroleAttribute) ?: @"";
    NSString *live_id = ax_copy_string(control, kAXIdentifierAttribute) ?: @"";
    if (is_secure_control(live_role, live_subrole, live_id)
        || !is_supported_editable_role(live_role)) {
      CFRelease(control);
      CFRelease(app);
      snprintf(out_detail, out_detail_len, "target control no longer qualifies as editable non-secure control");
      outcome = ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    if (use_cas_write) {
      NSString *live_rev = nil;
      if (!control_supports_conditional_write(control, &live_rev)) {
        CFRelease(control);
        CFRelease(app);
        snprintf(out_detail, out_detail_len, "target control no longer qualifies for conditional atomic revision write");
        outcome = ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
        goto cleanup;
      }
      if (live_rev == nil || ![live_rev isEqualToString:reg_rev]) {
        CFRelease(control);
        CFRelease(app);
        snprintf(out_detail, out_detail_len, "field manualEditVersion or incarnation changed before submission");
        outcome = ASSIST_EDIT_REFUSED_VALUE_CHANGED;
        goto cleanup;
      }

      /* Fail closed on kAXFocusedAttribute read error: unknown focus is treated as focused/unsafe! */
      bool is_focused = true;
      if (!ax_copy_bool_strict(control, kAXFocusedAttribute, &is_focused) || is_focused) {
        CFRelease(control);
        CFRelease(app);
        snprintf(out_detail, out_detail_len, "Finish editing this field, then select Resume");
        outcome = ASSIST_EDIT_REFUSED_FOCUSED;
        goto cleanup;
      }
    } else {
      if (!control_supports_standard_ax_value_write(control)) {
        CFRelease(control);
        CFRelease(app);
        snprintf(out_detail, out_detail_len, "target control kAXValueAttribute is not settable");
        outcome = ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
        goto cleanup;
      }
      /* Standard AppKit text views keep dormant NSWindow firstResponder (kAXFocusedAttribute=true) even in the background.
         Refuse as focused only when the target app is frontmost and recent user input arrived within the focus guard window. */
      NSRunningApplication *front_app = [[NSWorkspace sharedWorkspace] frontmostApplication];
      bool target_is_frontmost = (front_app != nil && front_app.processIdentifier == target_pid);
      if (target_is_frontmost) {
        bool is_focused = true;
        if (!ax_copy_bool_strict(control, kAXFocusedAttribute, &is_focused) || is_focused) {
          uint64_t recent_input_ns = atomic_load(&g_last_target_input_ns);
          uint64_t now_ns = assist_monotonic_ns();
          uint64_t focus_window_ms = (input_quiet_ms > 0 && (uint64_t)input_quiet_ms * 4ULL > 2000ULL)
            ? (uint64_t)input_quiet_ms * 4ULL
            : 2000ULL;
          if (recent_input_ns > 0 && now_ns >= recent_input_ns
              && (now_ns - recent_input_ns) < focus_window_ms * 1000000ULL) {
            CFRelease(control);
            CFRelease(app);
            snprintf(out_detail, out_detail_len, "Finish editing this field, then select Resume");
            outcome = ASSIST_EDIT_REFUSED_FOCUSED;
            goto cleanup;
          }
        }
      }
    }

    /* Fail closed on kAXValueAttribute read error: NEVER treat AX error as empty string! */
    AXError pre_val_err = kAXErrorSuccess;
    NSString *current_val = use_cas_write
      ? ax_copy_string_strict(control, kAXValueAttribute, &pre_val_err)
      : ax_copy_editable_text_value_strict(control, &pre_val_err);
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

    NSString *requested = [NSString stringWithUTF8String:new_value];
    if (use_cas_write) {
      /* Provably conditional atomic compare-and-swap submission for CAS-capable targets.
         Carries incarnation + manualEditVersion + value digest so delayed delivery refuses ABA type-then-clear manual edits. */
      NSString *expected_sha_str = [NSString stringWithUTF8String:expected_prev_sha256];
      NSData *cas_data = [NSJSONSerialization dataWithJSONObject:@{
        @"expectedSha256": expected_sha_str,
        @"expectedRevision": reg_rev,
        @"expectedIncarnation": @(expected_inc),
        @"expectedManualEditVersion": @(expected_manual_ver),
        @"newValue": requested,
      } options:0 error:nil];
      NSString *cas_payload = cas_data ? [[NSString alloc] initWithData:cas_data encoding:NSUTF8StringEncoding] : nil;
      if (cas_payload == nil) {
        CFRelease(control);
        CFRelease(app);
        snprintf(out_detail, out_detail_len, "failed to encode conditional CAS payload");
        outcome = ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION;
        goto cleanup;
      }

      AXError set_err = AXUIElementSetAttributeValue(control, kAssistConditionalValueAttr, (__bridge CFTypeRef)cas_payload);
      if (set_err != kAXErrorSuccess) {
        CFRelease(control);
        CFRelease(app);
        snprintf(out_detail, out_detail_len, "conditional CAS write refused by target control (%d)", (int)set_err);
        outcome = ASSIST_EDIT_REFUSED_VALUE_CHANGED;
        goto cleanup;
      }
    } else {
      AXError set_err = AXUIElementSetAttributeValue(control, kAXValueAttribute, (__bridge CFTypeRef)requested);
      if (set_err != kAXErrorSuccess) {
        CFRelease(control);
        CFRelease(app);
        snprintf(out_detail, out_detail_len, "AXValue write failed (%d)", (int)set_err);
        outcome = ASSIST_EDIT_AX_ERROR;
        goto cleanup;
      }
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
      NSString *readback = use_cas_write
        ? ax_copy_string_strict(control, kAXValueAttribute, &rb_err)
        : ax_copy_editable_text_value_strict(control, &rb_err);
      if (assist_monotonic_ns() > deadline_ns) {
        snprintf(out_detail, out_detail_len, "readback exceeded absolute deadline");
        outcome = ASSIST_EDIT_READBACK_TIMEOUT;
        break;
      }
      if (rb_err == kAXErrorSuccess && readback != nil && [readback isEqualToString:requested]) {
        if (use_cas_write) {
          NSString *post_rev = read_edit_revision(control);
          if (is_revoked(expected_revocation_seq)) {
            snprintf(out_detail, out_detail_len, "revoked concurrently with readback");
            outcome = ASSIST_EDIT_REVOKED_AFTER_SUBMISSION;
          } else if (post_rev == nil || ![post_rev isEqualToString:reg_rev]) {
            snprintf(out_detail, out_detail_len, "intervening manual edit revision changed during readback");
            outcome = ASSIST_EDIT_READBACK_MISMATCH;
          } else {
            snprintf(out_detail, out_detail_len, "readback matched requested value");
            outcome = ASSIST_EDIT_VERIFIED;
          }
        } else if (is_revoked(expected_revocation_seq)) {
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
  return assist_execute_background_edit_with_token(
    target_pid,
    NULL,
    control_identifier,
    control_title,
    window_index,
    expected_window_title,
    expected_document,
    expected_prev_sha256,
    NULL,
    NULL,
    0,
    new_value,
    expected_revocation_seq,
    ownership_deadline_ns,
    require_observer_healthy,
    input_quiet_ms,
    ax_timeout_ms,
    readback_timeout_ms,
    out_detail,
    out_detail_len
  );
}

static bool ax_window_contains_identifier(
  AXUIElementRef element,
  NSString *target_id,
  int depth,
  bool require_enabled
) {
  if (element == NULL || target_id == nil || target_id.length == 0 || depth > 16) return false;
  NSString *role = ax_copy_string(element, kAXRoleAttribute) ?: @"";
  if (is_excluded_overlay_role(role)) return false;
  NSString *subrole = ax_copy_string(element, kAXSubroleAttribute) ?: @"";
  NSString *cid = ax_copy_string(element, kAXIdentifierAttribute) ?: @"";
  if (is_secure_control(role, subrole, cid)) return false;
  if ([cid isEqualToString:target_id]) {
    if (!require_enabled || ax_copy_bool(element, kAXEnabledAttribute, true)) {
      return true;
    }
  }
  if (cid.length == 0
      && ([role isEqualToString:@"AXRow"] || [role isEqualToString:@"AXOutlineRow"])) {
    return false;
  }
  CFTypeRef children_ref = NULL;
  if (AXUIElementCopyAttributeValue(element, kAXChildrenAttribute, &children_ref) == kAXErrorSuccess && children_ref != NULL) {
    bool found = false;
    if (CFGetTypeID(children_ref) == CFArrayGetTypeID()) {
      CFArrayRef arr = (CFArrayRef)children_ref;
      CFIndex cnt = CFArrayGetCount(arr);
      for (CFIndex i = 0; i < cnt && !found; i++) {
        AXUIElementRef child = (AXUIElementRef)CFArrayGetValueAtIndex(arr, i);
        if (ax_window_contains_identifier(child, target_id, depth + 1, require_enabled)) {
          found = true;
        }
      }
    }
    CFRelease(children_ref);
    return found;
  }
  if (children_ref != NULL) CFRelease(children_ref);
  return false;
}

static NSSet<NSNumber *> *collect_in_scope_window_ids(
  int32_t target_pid,
  AXUIElementRef app,
  const char * const *allowed_documents,
  size_t allowed_documents_count,
  size_t *out_count
) {
  if (out_count != NULL) *out_count = 0;
  NSMutableSet<NSNumber *> *ids = [NSMutableSet set];
  CFTypeRef windows_ref = NULL;
  if (AXUIElementCopyAttributeValue(app, kAXWindowsAttribute, &windows_ref) != kAXErrorSuccess
      || windows_ref == NULL
      || CFGetTypeID(windows_ref) != CFArrayGetTypeID()) {
    if (windows_ref != NULL) CFRelease(windows_ref);
    return ids;
  }
  CFArrayRef win_arr = (CFArrayRef)windows_ref;
  CFIndex cnt = CFArrayGetCount(win_arr);
  size_t matched = 0;
  for (CFIndex i = 0; i < cnt; i++) {
    AXUIElementRef win = (AXUIElementRef)CFArrayGetValueAtIndex(win_arr, i);
    NSString *sub = ax_copy_string(win, kAXSubroleAttribute) ?: @"";
    if (sub.length > 0 && ![sub isEqualToString:@"AXStandardWindow"]) continue;
    bool minimized = false;
    if (ax_copy_bool_strict(win, kAXMinimizedAttribute, &minimized) && minimized) continue;
    NSString *raw_doc = ax_copy_string(win, kAXDocumentAttribute);
    NSString *eff_doc = effective_window_document_identity(target_pid, win, raw_doc) ?: @"";
    if (!document_matches_scope(eff_doc, allowed_documents, allowed_documents_count)) continue;
    matched++;
    uint32_t wid = ax_window_cg_id(win);
    if (wid != 0) [ids addObject:@(wid)];
  }
  CFRelease(windows_ref);
  if (out_count != NULL) *out_count = matched;
  return ids;
}

static NSSet<NSNumber *> *collect_non_sheet_app_window_ids(
  AXUIElementRef app,
  size_t *out_count
) {
  if (out_count != NULL) *out_count = 0;
  NSMutableSet<NSNumber *> *ids = [NSMutableSet set];
  CFTypeRef windows_ref = NULL;
  if (AXUIElementCopyAttributeValue(app, kAXWindowsAttribute, &windows_ref) != kAXErrorSuccess
      || windows_ref == NULL
      || CFGetTypeID(windows_ref) != CFArrayGetTypeID()) {
    if (windows_ref != NULL) CFRelease(windows_ref);
    return ids;
  }
  CFArrayRef win_arr = (CFArrayRef)windows_ref;
  CFIndex cnt = CFArrayGetCount(win_arr);
  size_t matched = 0;
  for (CFIndex i = 0; i < cnt; i++) {
    AXUIElementRef win = (AXUIElementRef)CFArrayGetValueAtIndex(win_arr, i);
    NSString *role = ax_copy_string(win, kAXRoleAttribute) ?: @"";
    NSString *sub = ax_copy_string(win, kAXSubroleAttribute) ?: @"";
    if ([role isEqualToString:@"AXSheet"]
        || [sub isEqualToString:@"AXSheet"]
        || [sub isEqualToString:@"AXSystemDialog"]) {
      continue;
    }
    bool minimized = false;
    if (ax_copy_bool_strict(win, kAXMinimizedAttribute, &minimized) && minimized) continue;
    matched++;
    uint32_t wid = ax_window_cg_id(win);
    if (wid != 0) [ids addObject:@(wid)];
  }
  CFRelease(windows_ref);
  if (out_count != NULL) *out_count = matched;
  return ids;
}

static bool read_disclosure_expanded(AXUIElementRef control, bool *out_expanded, bool *out_used_value_attr) {
  bool exp = false;
  if (ax_copy_bool_strict(control, CFSTR("AXExpanded"), &exp)) {
    if (out_expanded != NULL) *out_expanded = exp;
    if (out_used_value_attr != NULL) *out_used_value_attr = false;
    return true;
  }
  int64_t val = 0;
  if (ax_copy_int_strict(control, kAXValueAttribute, &val)) {
    if (out_expanded != NULL) *out_expanded = (val != 0);
    if (out_used_value_attr != NULL) *out_used_value_attr = true;
    return true;
  }
  return false;
}

static bool read_selectable_state(AXUIElementRef control, NSString *role, bool *out_selected) {
  bool sel = false;
  if (ax_copy_bool_strict(control, CFSTR("AXSelected"), &sel)) {
    if (out_selected != NULL) *out_selected = sel;
    return true;
  }
  if (![role isEqualToString:@"AXRow"] && ![role isEqualToString:@"AXOutlineRow"]) {
    int64_t val = 0;
    if (ax_copy_int_strict(control, kAXValueAttribute, &val)) {
      if (out_selected != NULL) *out_selected = (val == 1);
      return true;
    }
  }
  return false;
}

static bool ax_window_editable_target_is_empty(
  AXUIElementRef root,
  NSString *target_id,
  int depth,
  bool *out_found
) {
  if (root == NULL || target_id.length == 0 || depth > 16) return false;
  NSString *ident = ax_copy_string(root, kAXIdentifierAttribute) ?: @"";
  if ([ident isEqualToString:target_id]) {
    NSString *role = ax_copy_string(root, kAXRoleAttribute) ?: @"";
    if (is_supported_editable_role(role)
        && ax_copy_bool(root, kAXEnabledAttribute, true)
        && control_supports_standard_ax_value_write(root)) {
      if (out_found != NULL) *out_found = true;
      AXError val_err = kAXErrorSuccess;
      NSString *val = ax_copy_editable_text_value_strict(root, &val_err);
      return (val_err == kAXErrorSuccess
        && val != nil
        && [val stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]].length == 0);
    }
  } else if (ident.length == 0) {
    NSString *role = ax_copy_string(root, kAXRoleAttribute) ?: @"";
    if ([role isEqualToString:@"AXRow"] || [role isEqualToString:@"AXOutlineRow"]) {
      return false;
    }
  }
  CFTypeRef kids_ref = NULL;
  if (AXUIElementCopyAttributeValue(root, kAXChildrenAttribute, &kids_ref) == kAXErrorSuccess
      && kids_ref != NULL
      && CFGetTypeID(kids_ref) == CFArrayGetTypeID()) {
    CFArrayRef kids = (CFArrayRef)kids_ref;
    CFIndex n = CFArrayGetCount(kids);
    for (CFIndex i = 0; i < n; i++) {
      AXUIElementRef child = (AXUIElementRef)CFArrayGetValueAtIndex(kids, i);
      bool child_found = false;
      bool child_empty = ax_window_editable_target_is_empty(child, target_id, depth + 1, &child_found);
      if (child_found) {
        if (out_found != NULL) *out_found = true;
        CFRelease(kids_ref);
        return child_empty;
      }
    }
    CFRelease(kids_ref);
  }
  return false;
}

AssistUiActionOutcome assist_execute_ui_action_with_token(
  int32_t target_pid,
  const char *element_token,
  const char *control_identifier,
  const char *control_title,
  int32_t window_index,
  const char *expected_window_title,
  const char *expected_document,
  AssistUiActionType action_type,
  bool has_desired_checked,
  bool desired_checked,
  AssistUiExpectedEffect expected_effect,
  const char *expected_target_identifier,
  const char * const *allowed_documents,
  size_t allowed_documents_count,
  uint64_t expected_revocation_seq,
  uint64_t ownership_deadline_ns,
  bool require_observer_healthy,
  int32_t input_quiet_ms,
  int32_t ax_timeout_ms,
  int32_t verify_timeout_ms,
  char *out_detail,
  size_t out_detail_len
) {
  (void)control_title;
  bool expected_false = false;
  if (!atomic_compare_exchange_strong(&g_edit_in_flight, &expected_false, true)) {
    snprintf(out_detail, out_detail_len, "another desktop mutation is already in flight");
    return ASSIST_UI_REFUSED_BEFORE_SUBMISSION;
  }

  AssistUiActionOutcome outcome = ASSIST_UI_REFUSED_BEFORE_SUBMISSION;
  @autoreleasepool {
    if (is_revoked(expected_revocation_seq)
        || (ownership_deadline_ns > 0 && assist_monotonic_ns() >= ownership_deadline_ns)) {
      if (ownership_deadline_ns > 0 && assist_monotonic_ns() >= ownership_deadline_ns) {
        assist_observer_trigger_ownership_loss();
      }
      snprintf(out_detail, out_detail_len, "revoked, paused, or ownership deadline expired before UI action");
      outcome = ASSIST_UI_REFUSED_REVOKED;
      goto cleanup;
    }

    if (require_observer_healthy && !atomic_load(&g_tap_healthy)) {
      snprintf(out_detail, out_detail_len, "input observer unhealthy; refusing UI action");
      outcome = ASSIST_UI_REFUSED_REVOKED;
      goto cleanup;
    }

    uint64_t last_input = atomic_load(&g_last_target_input_ns);
    if (last_input > 0 && input_quiet_ms > 0) {
      uint64_t elapsed_ns = assist_monotonic_ns() - last_input;
      if (elapsed_ns < (uint64_t)input_quiet_ms * 1000000ULL) {
        snprintf(out_detail, out_detail_len, "target app input arrived within inputQuietMs");
        outcome = ASSIST_UI_REFUSED_QUIET_PERIOD;
        goto cleanup;
      }
    }

    if (!AXIsProcessTrusted() || target_pid <= 0 || element_token == NULL || element_token[0] == '\0') {
      snprintf(out_detail, out_detail_len, "accessibility unavailable or missing element token");
      outcome = ASSIST_UI_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    AssistObservedControlEntry reg;
    memset(&reg, 0, sizeof(reg));
    if (!lookup_observed_control(
      element_token,
      target_pid,
      window_index,
      expected_window_title,
      expected_document,
      control_identifier,
      &reg
    )) {
      snprintf(out_detail, out_detail_len, "control was not registered in latest observation");
      outcome = ASSIST_UI_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    AssistProcessInfo live_proc;
    memset(&live_proc, 0, sizeof(live_proc));
    if (!assist_get_process_info(target_pid, &live_proc)
        || live_proc.start_sec != reg.proc_start_sec
        || live_proc.start_usec != reg.proc_start_usec) {
      CFRelease(reg.window_ref);
      CFRelease(reg.control_ref);
      snprintf(out_detail, out_detail_len, "target process instance changed before UI action");
      outcome = ASSIST_UI_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    NSString *reg_doc = [NSString stringWithUTF8String:reg.document];
    if (!document_matches_scope(reg_doc, allowed_documents, allowed_documents_count)) {
      CFRelease(reg.window_ref);
      CFRelease(reg.control_ref);
      snprintf(out_detail, out_detail_len, "target document is outside canonical allowedDocuments scope");
      outcome = ASSIST_UI_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    AXUIElementRef app = AXUIElementCreateApplication(target_pid);
    AXUIElementSetMessagingTimeout(app, (float)(ax_timeout_ms > 0 ? ax_timeout_ms : 1000) / 1000.0f);

    CFTypeRef windows_ref = NULL;
    AXError err = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute, &windows_ref);
    if (err != kAXErrorSuccess || windows_ref == NULL || CFGetTypeID(windows_ref) != CFArrayGetTypeID()) {
      if (windows_ref != NULL) CFRelease(windows_ref);
      CFRelease(app);
      CFRelease(reg.window_ref);
      CFRelease(reg.control_ref);
      snprintf(out_detail, out_detail_len, "failed to access target app windows (AXError %d)", (int)err);
      outcome = ASSIST_UI_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    CFArrayRef win_arr = (CFArrayRef)windows_ref;
    AXUIElementRef win = resolve_exact_window(target_pid, win_arr, window_index, expected_window_title, expected_document, out_detail, out_detail_len);
    CFRelease(windows_ref);
    if (win == NULL || !CFEqual(win, reg.window_ref)) {
      bool had_win = (win != NULL);
      if (win != NULL) CFRelease(win);
      CFRelease(app);
      CFRelease(reg.window_ref);
      CFRelease(reg.control_ref);
      if (had_win) snprintf(out_detail, out_detail_len, "target window AX object identity changed");
      outcome = ASSIST_UI_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    NSString *raw_live_win_doc = ax_copy_string(win, kAXDocumentAttribute);
    NSString *live_win_doc = effective_window_document_identity(target_pid, win, raw_live_win_doc) ?: @"";
    if (!document_matches_scope(live_win_doc, allowed_documents, allowed_documents_count)) {
      CFRelease(win);
      CFRelease(app);
      CFRelease(reg.window_ref);
      CFRelease(reg.control_ref);
      snprintf(out_detail, out_detail_len, "live window document is outside canonical allowedDocuments scope");
      outcome = ASSIST_UI_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    NSString *reg_role = [NSString stringWithUTF8String:reg.role];
    NSString *reg_id = [NSString stringWithUTF8String:reg.identifier];
    NSString *reg_label = [NSString stringWithUTF8String:reg.static_label];
    bool is_menubar_item = [reg_role isEqualToString:@"AXMenuItem"];
    NSString *live_menubar_id = nil;
    NSString *live_menubar_label = nil;
    bool exact_control_present = is_menubar_item
      ? ax_menubar_contains_exact_element(app, reg.control_ref, &live_menubar_id, &live_menubar_label, NULL)
      : ax_tree_contains_exact_element(win, reg.control_ref, 0);
    if (!exact_control_present) {
      CFRelease(win);
      CFRelease(app);
      CFRelease(reg.window_ref);
      CFRelease(reg.control_ref);
      snprintf(out_detail, out_detail_len, "target AX element identity changed before UI action");
      outcome = ASSIST_UI_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    AXUIElementRef control = (AXUIElementRef)CFRetain(reg.control_ref);
    CFRelease(reg.window_ref);
    CFRelease(reg.control_ref);

    AXUIElementSetMessagingTimeout(control, (float)(ax_timeout_ms > 0 ? ax_timeout_ms : 1000) / 1000.0f);

    NSString *live_role = ax_copy_string(control, kAXRoleAttribute) ?: @"";
    NSString *live_subrole = ax_copy_string(control, kAXSubroleAttribute) ?: @"";
    NSString *live_id = is_menubar_item ? (live_menubar_id ?: @"") : (ax_copy_string(control, kAXIdentifierAttribute) ?: @"");
    NSString *live_title = is_menubar_item ? (live_menubar_label ?: @"") : (ax_copy_string(control, kAXTitleAttribute) ?: @"");

    if (is_secure_control(live_role, live_subrole, live_id)) {
      CFRelease(control);
      CFRelease(win);
      CFRelease(app);
      snprintf(out_detail, out_detail_len, "target control classified as secure");
      outcome = ASSIST_UI_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    /* Independent C-layer high-impact denylist firewall override (always overrides allowlist!). */
    if (is_denylisted_high_impact_control(control, live_role, live_subrole, live_id, reg_label, live_title)) {
      CFRelease(control);
      CFRelease(win);
      CFRelease(app);
      snprintf(out_detail, out_detail_len, "control blocked by native high-impact denylist firewall");
      outcome = ASSIST_UI_REFUSED_REQUIRES_USER_CLICK;
      goto cleanup;
    }

    /* Detect post-observation control mutation (role, identifier, or static title changed!). */
    bool row_like = [live_role isEqualToString:@"AXRow"] || [live_role isEqualToString:@"AXOutlineRow"] || [live_role isEqualToString:@"AXTab"];
    if (![live_role isEqualToString:reg_role]
        || ![live_id isEqualToString:reg_id]
        || (!row_like && reg_label.length > 0 && live_title.length > 0 && ![live_title isEqualToString:reg_label])) {
      CFRelease(control);
      CFRelease(win);
      CFRelease(app);
      snprintf(out_detail, out_detail_len, "control identity or label changed after observation");
      outcome = ASSIST_UI_REFUSED_REQUIRES_USER_CLICK;
      goto cleanup;
    }

    bool enabled = false;
    if (!ax_copy_bool_strict(control, kAXEnabledAttribute, &enabled) || !enabled) {
      CFRelease(control);
      CFRelease(win);
      CFRelease(app);
      snprintf(out_detail, out_detail_len, "target control is disabled or enabled state unreadable");
      outcome = ASSIST_UI_REFUSED_PRECONDITION;
      goto cleanup;
    }

    /* Action-specific preconditions & target-anchored pre-snapshots. */
    bool pre_expanded = false;
    bool pre_expanded_via_value = false;
    NSSet<NSNumber *> *pre_window_ids = nil;
    size_t pre_window_count = 0;
    NSSet<NSNumber *> *pre_all_window_ids = nil;
    size_t pre_all_window_count = 0;
    bool pre_win_fullscreen = false;
    NSString *target_id_ns = (expected_target_identifier != NULL && expected_target_identifier[0] != '\0')
      ? [NSString stringWithUTF8String:expected_target_identifier]
      : @"";
    bool use_selected_attr_write = false;

    if (action_type == ASSIST_UI_ACTION_TOGGLE) {
      if (![live_role isEqualToString:@"AXCheckBox"] || !has_desired_checked) {
        CFRelease(control);
        CFRelease(win);
        CFRelease(app);
        snprintf(out_detail, out_detail_len, "toggle requires AXCheckBox and desiredChecked");
        outcome = ASSIST_UI_REFUSED_PRECONDITION;
        goto cleanup;
      }
      int64_t cur_val = -1;
      if (!ax_copy_int_strict(control, kAXValueAttribute, &cur_val) || (cur_val != 0 && cur_val != 1)) {
        CFRelease(control);
        CFRelease(win);
        CFRelease(app);
        snprintf(out_detail, out_detail_len, "checkbox is mixed or unreadable before toggle");
        outcome = ASSIST_UI_REFUSED_PRECONDITION;
        goto cleanup;
      }
      int64_t wanted = desired_checked ? 1 : 0;
      if (cur_val == wanted) {
        CFRelease(control);
        CFRelease(win);
        CFRelease(app);
        snprintf(out_detail, out_detail_len, "checkbox already matches desiredChecked");
        outcome = ASSIST_UI_REFUSED_PRECONDITION;
        goto cleanup;
      }
    } else if (action_type == ASSIST_UI_ACTION_SELECT) {
      bool is_row = [live_role isEqualToString:@"AXRow"] || [live_role isEqualToString:@"AXOutlineRow"];
      bool is_radio_or_tab = [live_role isEqualToString:@"AXRadioButton"]
        || [live_role isEqualToString:@"AXTab"]
        || [live_role isEqualToString:@"AXButton"];
      if (!is_row && !is_radio_or_tab) {
        CFRelease(control);
        CFRelease(win);
        CFRelease(app);
        snprintf(out_detail, out_detail_len, "select role is not eligible");
        outcome = ASSIST_UI_REFUSED_PRECONDITION;
        goto cleanup;
      }
      if ((is_row || [live_role isEqualToString:@"AXTab"]) && live_id.length == 0) {
        CFRelease(control);
        CFRelease(win);
        CFRelease(app);
        snprintf(out_detail, out_detail_len, "row/tab select requires a stable controlIdentifier");
        outcome = ASSIST_UI_REFUSED_REQUIRES_USER_CLICK;
        goto cleanup;
      }
      bool cur_sel = false;
      if (!read_selectable_state(control, live_role, &cur_sel) || cur_sel) {
        CFRelease(control);
        CFRelease(win);
        CFRelease(app);
        snprintf(out_detail, out_detail_len, "selectable control is already selected or unreadable");
        outcome = ASSIST_UI_REFUSED_PRECONDITION;
        goto cleanup;
      }
      if (is_row) {
        Boolean settable = false;
        if (AXUIElementIsAttributeSettable(control, CFSTR("AXSelected"), &settable) != kAXErrorSuccess || !settable) {
          CFRelease(control);
          CFRelease(win);
          CFRelease(app);
          snprintf(out_detail, out_detail_len, "row kAXSelectedAttribute is not settable");
          outcome = ASSIST_UI_REFUSED_PRECONDITION;
          goto cleanup;
        }
        use_selected_attr_write = true;
      }
    } else if (action_type == ASSIST_UI_ACTION_PRESS) {
      if (![live_role isEqualToString:@"AXButton"]
          && ![live_role isEqualToString:@"AXDisclosureTriangle"]
          && ![live_role isEqualToString:@"AXMenuItem"]) {
        CFRelease(control);
        CFRelease(win);
        CFRelease(app);
        snprintf(out_detail, out_detail_len, "press role is not eligible");
        outcome = ASSIST_UI_REFUSED_REQUIRES_USER_CLICK;
        goto cleanup;
      }
      if (expected_effect == ASSIST_UI_EFFECT_NONE) {
        CFRelease(control);
        CFRelease(win);
        CFRelease(app);
        snprintf(out_detail, out_detail_len, "press requires a target-anchored expectedEffect");
        outcome = ASSIST_UI_REFUSED_PRECONDITION;
        goto cleanup;
      }
      if (expected_effect == ASSIST_UI_EFFECT_DISCLOSURE_EXPANDED_FLIP) {
        if (!read_disclosure_expanded(control, &pre_expanded, &pre_expanded_via_value)) {
          CFRelease(control);
          CFRelease(win);
          CFRelease(app);
          snprintf(out_detail, out_detail_len, "disclosure expanded attribute unreadable before press");
          outcome = ASSIST_UI_REFUSED_PRECONDITION;
          goto cleanup;
        }
      } else if (expected_effect == ASSIST_UI_EFFECT_IN_SCOPE_WINDOW_OPENED) {
        pre_window_ids = collect_in_scope_window_ids(target_pid, app, allowed_documents, allowed_documents_count, &pre_window_count);
        pre_all_window_ids = collect_non_sheet_app_window_ids(app, &pre_all_window_count);
        pre_win_fullscreen = ax_copy_bool(win, CFSTR("AXFullScreen"), false);
      } else if (expected_effect == ASSIST_UI_EFFECT_TARGET_CONTROL_APPEARED) {
        if (target_id_ns.length == 0 || ax_window_contains_identifier(win, target_id_ns, 0, false)) {
          CFRelease(control);
          CFRelease(win);
          CFRelease(app);
          snprintf(out_detail, out_detail_len, "expectedTargetIdentifier is missing or already present before press");
          outcome = ASSIST_UI_REFUSED_PRECONDITION;
          goto cleanup;
        }
      } else if (expected_effect == ASSIST_UI_EFFECT_TARGET_CONTROL_DISAPPEARED) {
        if (target_id_ns.length > 0 && !ax_window_contains_identifier(win, target_id_ns, 0, false)) {
          CFRelease(control);
          CFRelease(win);
          CFRelease(app);
          snprintf(out_detail, out_detail_len, "expectedTargetIdentifier is already absent before press");
          outcome = ASSIST_UI_REFUSED_PRECONDITION;
          goto cleanup;
        }
      } else if (expected_effect == ASSIST_UI_EFFECT_IN_WINDOW_ITEM_CREATED) {
        if (target_id_ns.length == 0) {
          CFRelease(control);
          CFRelease(win);
          CFRelease(app);
          snprintf(out_detail, out_detail_len, "in-window-item-created requires expectedTargetIdentifier");
          outcome = ASSIST_UI_REFUSED_PRECONDITION;
          goto cleanup;
        }
      }
    } else {
      CFRelease(control);
      CFRelease(win);
      CFRelease(app);
      snprintf(out_detail, out_detail_len, "unsupported UI action type");
      outcome = ASSIST_UI_REFUSED_BEFORE_SUBMISSION;
      goto cleanup;
    }

    if (is_revoked(expected_revocation_seq)
        || (require_observer_healthy && !atomic_load(&g_tap_healthy))
        || (ownership_deadline_ns > 0 && assist_monotonic_ns() >= ownership_deadline_ns)) {
      if (ownership_deadline_ns > 0 && assist_monotonic_ns() >= ownership_deadline_ns) {
        assist_observer_trigger_ownership_loss();
      }
      CFRelease(control);
      CFRelease(win);
      CFRelease(app);
      snprintf(out_detail, out_detail_len, "revoked or ownership deadline expired at atomic UI action submission point");
      outcome = ASSIST_UI_REFUSED_REVOKED;
      goto cleanup;
    }

    uint64_t verify_budget_ns = (uint64_t)(verify_timeout_ms > 0 ? verify_timeout_ms : 1500) * 1000000ULL;
    uint64_t verify_deadline_ns = assist_monotonic_ns() + verify_budget_ns;
    uint64_t deadline_ns = (ownership_deadline_ns > 0 && ownership_deadline_ns < verify_deadline_ns)
      ? ownership_deadline_ns
      : verify_deadline_ns;

    /* Submit mutation via Accessibility API only (zero CGEventPost or raw coordinate clicks). */
    AXError act_err = use_selected_attr_write
      ? AXUIElementSetAttributeValue(control, CFSTR("AXSelected"), kCFBooleanTrue)
      : AXUIElementPerformAction(control, kAXPressAction);
    if (act_err != kAXErrorSuccess) {
      CFRelease(control);
      CFRelease(win);
      CFRelease(app);
      snprintf(out_detail, out_detail_len, "AX UI action returned AXError %d", (int)act_err);
      outcome = ASSIST_UI_AX_ERROR;
      goto cleanup;
    }

    /* Poll for the target-anchored postcondition until deadline_ns. Bare kAXErrorSuccess NEVER verifies! */
    bool verified = false;
    while (true) {
      if (is_revoked(expected_revocation_seq)) {
        snprintf(out_detail, out_detail_len, "revoked while verifying UI action postcondition");
        outcome = ASSIST_UI_REVOKED_AFTER_SUBMISSION;
        break;
      }

      if (action_type == ASSIST_UI_ACTION_TOGGLE) {
        int64_t post_val = -1;
        if (ax_copy_int_strict(control, kAXValueAttribute, &post_val)
            && post_val == (desired_checked ? 1 : 0)) {
          verified = true;
          snprintf(out_detail, out_detail_len, "checkbox state verified as %s", desired_checked ? "checked" : "unchecked");
          break;
        }
      } else if (action_type == ASSIST_UI_ACTION_SELECT) {
        bool post_sel = false;
        if (read_selectable_state(control, live_role, &post_sel) && post_sel) {
          verified = true;
          snprintf(out_detail, out_detail_len, "control selection verified");
          break;
        }
      } else if (action_type == ASSIST_UI_ACTION_PRESS) {
        if (expected_effect == ASSIST_UI_EFFECT_DISCLOSURE_EXPANDED_FLIP) {
          bool post_exp = pre_expanded;
          bool ok_read = pre_expanded_via_value
            ? false
            : ax_copy_bool_strict(control, CFSTR("AXExpanded"), &post_exp);
          if (!ok_read) {
            int64_t val = 0;
            if (ax_copy_int_strict(control, kAXValueAttribute, &val)) {
              post_exp = (val != 0);
              ok_read = true;
            }
          }
          if (ok_read && post_exp != pre_expanded) {
            verified = true;
            snprintf(out_detail, out_detail_len, "disclosure expanded state flipped");
            break;
          }
        } else if (expected_effect == ASSIST_UI_EFFECT_IN_SCOPE_WINDOW_OPENED) {
          size_t post_count = 0;
          NSSet<NSNumber *> *post_ids = collect_in_scope_window_ids(target_pid, app, allowed_documents, allowed_documents_count, &post_count);
          bool opened = false;
          for (NSNumber *wid in post_ids) {
            if (![pre_window_ids containsObject:wid]) {
              opened = true;
              break;
            }
          }
          if (!opened && post_ids.count == 0 && post_count > pre_window_count) {
            opened = true;
          }
          if (!opened) {
            size_t post_all_count = 0;
            NSSet<NSNumber *> *post_all_ids = collect_non_sheet_app_window_ids(app, &post_all_count);
            for (NSNumber *wid in post_all_ids) {
              if (![pre_all_window_ids containsObject:wid]) {
                opened = true;
                break;
              }
            }
            if (!opened && post_all_count > pre_all_window_count) {
              opened = true;
            }
          }
          if (!opened && !pre_win_fullscreen && ax_copy_bool(win, CFSTR("AXFullScreen"), false)) {
            opened = true;
          }
          if (opened) {
            verified = true;
            snprintf(out_detail, out_detail_len, "new in-scope target window appeared");
            break;
          }
        } else if (expected_effect == ASSIST_UI_EFFECT_TARGET_CONTROL_APPEARED) {
          if (ax_window_contains_identifier(win, target_id_ns, 0, true)) {
            verified = true;
            snprintf(out_detail, out_detail_len, "expected target control appeared and is enabled");
            break;
          }
        } else if (expected_effect == ASSIST_UI_EFFECT_TARGET_CONTROL_DISAPPEARED) {
          bool sheet_err = false;
          bool has_sheet = ax_window_has_sheets(win, &sheet_err);
          if (has_sheet || sheet_err) {
            snprintf(out_detail, out_detail_len, "press spawned a modal sheet; postcondition not verified");
            outcome = ASSIST_UI_VERIFY_TIMEOUT;
            break;
          }
          bool gone = target_id_ns.length > 0
            ? !ax_window_contains_identifier(win, target_id_ns, 0, false)
            : !ax_tree_contains_exact_element(win, control, 0);
          if (gone) {
            verified = true;
            snprintf(out_detail, out_detail_len, "expected target control disappeared without modal sheet");
            break;
          }
        } else if (expected_effect == ASSIST_UI_EFFECT_IN_WINDOW_ITEM_CREATED) {
          bool sheet_err = false;
          bool has_sheet = ax_window_has_sheets(win, &sheet_err);
          if (has_sheet || sheet_err) {
            snprintf(out_detail, out_detail_len, "press spawned a modal sheet; item creation not verified");
            outcome = ASSIST_UI_VERIFY_TIMEOUT;
            break;
          }
          bool post_found = false;
          bool post_target_empty = ax_window_editable_target_is_empty(win, target_id_ns, 0, &post_found);
          if (post_found && post_target_empty) {
            verified = true;
            snprintf(out_detail, out_detail_len, "in-window item creation verified with empty editable target");
            break;
          }
        }
      }

      if (assist_monotonic_ns() >= deadline_ns) {
        if (ownership_deadline_ns > 0 && assist_monotonic_ns() >= ownership_deadline_ns) {
          assist_observer_trigger_ownership_loss();
        }
        snprintf(out_detail, out_detail_len, "UI action postcondition did not verify before timeout");
        outcome = ASSIST_UI_VERIFY_TIMEOUT;
        break;
      }
      usleep(25000);
    }

    CFRelease(control);
    CFRelease(win);
    CFRelease(app);
    if (verified) {
      outcome = ASSIST_UI_VERIFIED;
    }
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
    if (expected_document == NULL || expected_document[0] == '\0'
        || canonicalize_document_identity([NSString stringWithUTF8String:expected_document]) == nil) {
      snprintf(out_detail, out_detail_len, "recovery check requires valid canonical local document identity");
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
    AXUIElementRef win = resolve_exact_window(target_pid, win_arr, window_index, expected_window_title, expected_document, out_detail, out_detail_len);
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
    NSString *val = ax_copy_editable_text_value_strict(control, &val_err);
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

static bool rect_exact_equal(CGRect a, CGRect b) {
  return a.origin.x == b.origin.x
    && a.origin.y == b.origin.y
    && a.size.width == b.size.width
    && a.size.height == b.size.height;
}

static bool capture_deadline_or_revoked(uint64_t expected_revocation_seq, uint64_t deadline_ns) {
  if (is_revoked(expected_revocation_seq)) return true;
  if (deadline_ns > 0 && assist_monotonic_ns() >= deadline_ns) return true;
  return false;
}

static float remaining_ax_timeout_seconds(int32_t ax_timeout_ms, uint64_t deadline_ns) {
  int32_t base_ms = ax_timeout_ms > 0 ? ax_timeout_ms : 1000;
  if (deadline_ns > 0) {
    uint64_t now = assist_monotonic_ns();
    if (now >= deadline_ns) return 0.001f;
    int64_t rem_ms = (int64_t)((deadline_ns - now) / 1000000ULL);
    if (rem_ms < base_ms) base_ms = (int32_t)(rem_ms > 0 ? rem_ms : 1);
  }
  return (float)base_ms / 1000.0f;
}

static double display_backing_scale(CGDirectDisplayID display_id) {
  CGDisplayModeRef mode = CGDisplayCopyDisplayMode(display_id);
  if (mode == NULL) return 0.0;
  size_t px_w = CGDisplayModeGetPixelWidth(mode);
  size_t pt_w = CGDisplayModeGetWidth(mode);
  size_t px_h = CGDisplayModeGetPixelHeight(mode);
  size_t pt_h = CGDisplayModeGetHeight(mode);
  CGDisplayModeRelease(mode);
  if (pt_w == 0 || pt_h == 0 || px_w == 0 || px_h == 0) return 0.0;
  double sx = (double)px_w / (double)pt_w;
  double sy = (double)px_h / (double)pt_h;
  if (!isfinite(sx) || !isfinite(sy) || sx <= 0.0 || sx != sy) return 0.0;
  return sx;
}

/* Zero-value-read recursive visual layout re-audit used before AND after capture to prove
   exact child geometry, protected mask, and cue continuity across capture. */
static void audit_window_visual_layout_only(
  AXUIElementRef element,
  int depth,
  int max_nodes,
  uint64_t expected_revocation_seq,
  uint64_t deadline_ns,
  NSMutableArray *visual_cues,
  NSMutableArray *visual_mask_rects,
  AssistWindowVisualAudit *audit
) {
  if (element == NULL) return;
  if (capture_deadline_or_revoked(expected_revocation_seq, deadline_ns)) {
    audit->enumeration_complete = false;
    return;
  }
  if (depth > 16 || audit->nodes_visited >= max_nodes) {
    audit->enumeration_complete = false;
    return;
  }
  audit->nodes_visited++;

  AXError role_err = kAXErrorSuccess;
  NSString *role = ax_copy_string_strict(element, kAXRoleAttribute, &role_err);
  if (capture_deadline_or_revoked(expected_revocation_seq, deadline_ns)) {
    audit->enumeration_complete = false;
    return;
  }
  if (role_err != kAXErrorSuccess || role == nil || role.length == 0) {
    audit->unknown_child_encountered = true;
    audit->enumeration_complete = false;
    return;
  }
  AXError sub_err = kAXErrorSuccess;
  NSString *subrole = ax_copy_string_strict(element, kAXSubroleAttribute, &sub_err);
  if (capture_deadline_or_revoked(expected_revocation_seq, deadline_ns)) {
    audit->enumeration_complete = false;
    return;
  }
  if (!ax_optional_string_ok(sub_err)) {
    audit->unknown_child_encountered = true;
    audit->enumeration_complete = false;
    return;
  }
  if (subrole == nil) subrole = @"";
  AXError id_err = kAXErrorSuccess;
  NSString *identifier = ax_copy_string_strict(element, kAXIdentifierAttribute, &id_err);
  if (capture_deadline_or_revoked(expected_revocation_seq, deadline_ns)) {
    audit->enumeration_complete = false;
    return;
  }
  if (!ax_optional_string_ok(id_err)) {
    audit->unknown_child_encountered = true;
    audit->enumeration_complete = false;
    return;
  }
  if (identifier == nil) identifier = @"";

  if (is_excluded_overlay_role(role)) {
    audit->has_sheets_or_overlays = true;
    audit->enumeration_complete = false;
    return;
  }

  if (is_secure_control(role, subrole, identifier)) {
    CGRect frame = CGRectZero;
    if (ax_copy_frame_strict(element, &frame)) {
      add_mask_rect_entry(visual_mask_rects, @"secure_field", frame);
    } else {
      audit->missing_mask_geometry = true;
      audit->enumeration_complete = false;
    }
    return;
  }

  if ([role isEqualToString:@"AXStaticText"]) {
    CGRect frame = CGRectZero;
    bool dyn = is_dynamic_or_reflected_static_text(identifier, role, subrole);
    if (ax_copy_frame_strict(element, &frame)) {
      add_mask_rect_entry(visual_mask_rects, dyn ? @"reflected_or_dynamic_text" : @"ambiguous_text", frame);
    } else {
      audit->missing_mask_geometry = true;
      audit->enumeration_complete = false;
    }
    return;
  }

  if ([role isEqualToString:@"AXImage"]) {
    if (is_allowlisted_static_visual_cue_meta(role, subrole, identifier)) {
      bool no_title = ax_attr_is_empty_or_absent(element, kAXTitleAttribute);
      if (capture_deadline_or_revoked(expected_revocation_seq, deadline_ns)) {
        audit->enumeration_complete = false;
        return;
      }
      bool no_desc = ax_attr_is_empty_or_absent(element, kAXDescriptionAttribute);
      if (capture_deadline_or_revoked(expected_revocation_seq, deadline_ns)) {
        audit->enumeration_complete = false;
        return;
      }
      CFTypeRef img_children = NULL;
      AXError ch_err = AXUIElementCopyAttributeValue(element, kAXChildrenAttribute, &img_children);
      bool zero_children = false;
      if (ch_err == kAXErrorAttributeUnsupported || ch_err == kAXErrorNoValue) {
        zero_children = true;
      } else if (ch_err == kAXErrorSuccess && img_children != NULL && CFGetTypeID(img_children) == CFArrayGetTypeID()) {
        zero_children = (CFArrayGetCount((CFArrayRef)img_children) == 0);
      }
      if (img_children != NULL) CFRelease(img_children);
      if (capture_deadline_or_revoked(expected_revocation_seq, deadline_ns)) {
        audit->enumeration_complete = false;
        return;
      }
      CGRect cue_frame = CGRectZero;
      bool frame_ok = ax_copy_frame_strict(element, &cue_frame);
      if (capture_deadline_or_revoked(expected_revocation_seq, deadline_ns)) {
        audit->enumeration_complete = false;
        return;
      }
      if (no_title && no_desc && zero_children && frame_ok) {
        [visual_cues addObject:@{
          @"identifier": identifier,
          @"role": role,
          @"subrole": subrole,
          @"bounds": @{
            @"x": @(cue_frame.origin.x),
            @"y": @(cue_frame.origin.y),
            @"width": @(cue_frame.size.width),
            @"height": @(cue_frame.size.height),
          },
        }];
      } else {
        if (!frame_ok) audit->missing_mask_geometry = true;
        else audit->unknown_child_encountered = true;
        audit->enumeration_complete = false;
      }
    } else {
      audit->unknown_child_encountered = true;
      audit->enumeration_complete = false;
    }
    return;
  }

  bool is_interactive = is_supported_interactive_role(role);
  if (is_interactive) {
    CGRect frame = CGRectZero;
    bool editable_role = is_supported_editable_role(role);
    if (ax_copy_frame_strict(element, &frame)) {
      add_mask_rect_entry(visual_mask_rects, editable_role ? @"editable_field" : @"interactive_control", frame);
    } else {
      audit->missing_mask_geometry = true;
      audit->enumeration_complete = false;
    }
    if (capture_deadline_or_revoked(expected_revocation_seq, deadline_ns)) {
      audit->enumeration_complete = false;
      return;
    }
  } else if (!is_known_container_role(role)) {
    audit->unknown_child_encountered = true;
    audit->enumeration_complete = false;
  }

  if (capture_deadline_or_revoked(expected_revocation_seq, deadline_ns)) {
    audit->enumeration_complete = false;
    return;
  }
  CFTypeRef children_ref = NULL;
  AXError children_err = AXUIElementCopyAttributeValue(element, kAXChildrenAttribute, &children_ref);
  if (children_err == kAXErrorSuccess && children_ref != NULL) {
    if (CFGetTypeID(children_ref) == CFArrayGetTypeID()) {
      CFArrayRef arr = (CFArrayRef)children_ref;
      CFIndex cnt = CFArrayGetCount(arr);
      if (depth > 0 && !is_interactive && [role isEqualToString:@"AXGroup"] && cnt == 0) {
        audit->unknown_child_encountered = true;
        audit->enumeration_complete = false;
      }
      for (CFIndex i = 0; i < cnt; i++) {
        if (audit->nodes_visited >= max_nodes || capture_deadline_or_revoked(expected_revocation_seq, deadline_ns)) {
          audit->enumeration_complete = false;
          break;
        }
        AXUIElementRef child = (AXUIElementRef)CFArrayGetValueAtIndex(arr, i);
        audit_window_visual_layout_only(
          child,
          depth + 1,
          max_nodes,
          expected_revocation_seq,
          deadline_ns,
          visual_cues,
          visual_mask_rects,
          audit
        );
      }
    } else {
      audit->enumeration_complete = false;
    }
    CFRelease(children_ref);
  } else if (children_err != kAXErrorAttributeUnsupported && children_err != kAXErrorNoValue) {
    if (children_ref != NULL) CFRelease(children_ref);
    audit->enumeration_complete = false;
  } else if (depth > 0 && !is_interactive && [role isEqualToString:@"AXGroup"]) {
    if (children_ref != NULL) CFRelease(children_ref);
    audit->unknown_child_encountered = true;
    audit->enumeration_complete = false;
  } else if (children_ref != NULL) {
    CFRelease(children_ref);
  }
}

bool assist_validate_window_for_capture(
  int32_t target_pid,
  int32_t window_index,
  uint32_t expected_cg_window_id,
  const char *expected_window_title,
  const char *expected_document,
  const char *expected_layout_digest,
  const char *expected_layout_revision,
  const char * const *allowed_documents,
  size_t allowed_documents_count,
  double crop_x,
  double crop_y,
  double crop_width,
  double crop_height,
  double expected_window_x,
  double expected_window_y,
  double expected_window_width,
  double expected_window_height,
  uint32_t expected_display_id,
  int32_t max_nodes,
  uint64_t expected_revocation_seq,
  uint64_t deadline_ns,
  int32_t ax_timeout_ms,
  AssistCaptureWindowValidation *out_validation
) {
  if (out_validation == NULL) return false;
  memset(out_validation, 0, sizeof(*out_validation));

  @autoreleasepool {
    if (capture_deadline_or_revoked(expected_revocation_seq, deadline_ns)) {
      snprintf(out_validation->detail, sizeof(out_validation->detail), "revoked or deadline exceeded before window validation");
      return false;
    }
    out_validation->accessibility_granted = AXIsProcessTrusted() ? true : false;
    out_validation->screen_recording_granted = CGPreflightScreenCaptureAccess() ? true : false;
    if (!out_validation->accessibility_granted || !out_validation->screen_recording_granted) {
      snprintf(out_validation->detail, sizeof(out_validation->detail), "missing Accessibility or Screen Recording permission");
      return false;
    }
    if (target_pid <= 0 || expected_cg_window_id == 0 || max_nodes <= 0
        || expected_layout_revision == NULL || expected_layout_revision[0] == '\0'
        || !parse_layout_revision([NSString stringWithUTF8String:expected_layout_revision], NULL, NULL)
        || !isfinite(crop_x) || !isfinite(crop_y) || !isfinite(crop_width) || !isfinite(crop_height)
        || crop_width <= 0.0 || crop_height <= 0.0
        || !isfinite(expected_window_x) || !isfinite(expected_window_y)
        || !isfinite(expected_window_width) || !isfinite(expected_window_height)
        || expected_window_width <= 0.0 || expected_window_height <= 0.0) {
      snprintf(out_validation->detail, sizeof(out_validation->detail), "invalid capture validation arguments");
      return false;
    }

    AssistObservedWindowEntry reg;
    memset(&reg, 0, sizeof(reg));
    if (!lookup_observed_window(target_pid, window_index, expected_cg_window_id, &reg)
        || reg.layout_digest[0] == '\0'
        || reg.layout_revision[0] == '\0') {
      if (reg.window_ref != NULL) CFRelease(reg.window_ref);
      snprintf(out_validation->detail, sizeof(out_validation->detail), "window, layout digest, or layout revision not found in latest observation registry");
      return false;
    }
    if (expected_layout_digest != NULL && expected_layout_digest[0] != '\0'
        && strcmp(reg.layout_digest, expected_layout_digest) != 0) {
      CFRelease(reg.window_ref);
      snprintf(out_validation->detail, sizeof(out_validation->detail), "expected layout digest mismatch with registered observation");
      return false;
    }
    if (strcmp(reg.layout_revision, expected_layout_revision) != 0) {
      CFRelease(reg.window_ref);
      snprintf(out_validation->detail, sizeof(out_validation->detail), "expected layout revision mismatch with registered observation");
      return false;
    }

    AssistProcessInfo live_proc;
    memset(&live_proc, 0, sizeof(live_proc));
    if (!assist_get_process_info(target_pid, &live_proc)
        || live_proc.start_sec != reg.proc_start_sec
        || live_proc.start_usec != reg.proc_start_usec) {
      CFRelease(reg.window_ref);
      snprintf(out_validation->detail, sizeof(out_validation->detail), "target process birth changed");
      return false;
    }

    CGRect expected_bounds = CGRectMake(expected_window_x, expected_window_y, expected_window_width, expected_window_height);
    CGRect crop_rect = CGRectMake(crop_x, crop_y, crop_width, crop_height);

    if (capture_deadline_or_revoked(expected_revocation_seq, deadline_ns)) {
      CFRelease(reg.window_ref);
      snprintf(out_validation->detail, sizeof(out_validation->detail), "revoked or deadline exceeded before AX lookup");
      return false;
    }

    AXUIElementRef app = AXUIElementCreateApplication(target_pid);
    AXUIElementSetMessagingTimeout(app, remaining_ax_timeout_seconds(ax_timeout_ms, deadline_ns));
    CFTypeRef windows_ref = NULL;
    AXError ax_err = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute, &windows_ref);
    if (ax_err != kAXErrorSuccess || windows_ref == NULL || CFGetTypeID(windows_ref) != CFArrayGetTypeID()) {
      if (windows_ref != NULL) CFRelease(windows_ref);
      CFRelease(app);
      CFRelease(reg.window_ref);
      snprintf(out_validation->detail, sizeof(out_validation->detail), "failed to enumerate live AX windows");
      return false;
    }

    CFArrayRef win_arr = (CFArrayRef)windows_ref;
    CFIndex win_count = CFArrayGetCount(win_arr);

    /* Revalidate the ENTIRE multi-window set: confirm every non-scope window is cleanly excluded and
       every in-scope window matches the observed set with unchanged layout revision and zero sheets. */
    size_t expected_scope_count = observed_window_count_for_pid(target_pid);
    size_t matched_scope_count = 0;
    for (CFIndex i = 0; i < win_count; i++) {
      if (capture_deadline_or_revoked(expected_revocation_seq, deadline_ns)) {
        CFRelease(windows_ref);
        CFRelease(app);
        CFRelease(reg.window_ref);
        snprintf(out_validation->detail, sizeof(out_validation->detail), "revoked or deadline exceeded during multi-window revalidation");
        return false;
      }
      AXUIElementRef cand = (AXUIElementRef)CFArrayGetValueAtIndex(win_arr, i);
      AXUIElementSetMessagingTimeout(cand, remaining_ax_timeout_seconds(ax_timeout_ms, deadline_ns));

      AXError c_sub_err = kAXErrorSuccess;
      NSString *c_sub = ax_copy_string_strict(cand, kAXSubroleAttribute, &c_sub_err);
      if (!ax_optional_string_ok(c_sub_err)) {
        CFRelease(windows_ref);
        CFRelease(app);
        CFRelease(reg.window_ref);
        snprintf(out_validation->detail, sizeof(out_validation->detail), "unreadable sibling window subrole during capture validation");
        return false;
      }
      if (c_sub != nil && c_sub.length > 0 && ![c_sub isEqualToString:@"AXStandardWindow"]) {
        continue;
      }
      bool c_min = false;
      AXError c_min_err = kAXErrorSuccess;
      bool c_min_ok = ax_copy_bool_strict_err(cand, kAXMinimizedAttribute, &c_min, &c_min_err);
      if (!ax_optional_string_ok(c_min_err)) {
        CFRelease(windows_ref);
        CFRelease(app);
        CFRelease(reg.window_ref);
        snprintf(out_validation->detail, sizeof(out_validation->detail), "unreadable sibling window minimized state");
        return false;
      }
      if (c_min_ok && c_min) {
        continue;
      }
      AXError c_doc_err = kAXErrorSuccess;
      NSString *raw_c_doc = ax_copy_string_strict(cand, kAXDocumentAttribute, &c_doc_err);
      if (!ax_optional_string_ok(c_doc_err)) {
        CFRelease(windows_ref);
        CFRelease(app);
        CFRelease(reg.window_ref);
        snprintf(out_validation->detail, sizeof(out_validation->detail), "unreadable sibling window document during capture validation");
        return false;
      }
      NSString *c_doc = effective_window_document_identity(target_pid, cand, raw_c_doc) ?: @"";
      if (!document_matches_scope(c_doc, allowed_documents, allowed_documents_count)) {
        continue;
      }

      /* In-scope window must match an observed window entry with unchanged layout revision, zero sheets, and valid frame. */
      AssistObservedWindowEntry sib_reg;
      memset(&sib_reg, 0, sizeof(sib_reg));
      if (!lookup_observed_window_by_ref(target_pid, cand, &sib_reg) || sib_reg.layout_revision[0] == '\0') {
        if (sib_reg.window_ref != NULL) CFRelease(sib_reg.window_ref);
        CFRelease(windows_ref);
        CFRelease(app);
        CFRelease(reg.window_ref);
        snprintf(out_validation->detail, sizeof(out_validation->detail), "new or unrecognized in-scope window appeared");
        return false;
      }
      CFRelease(sib_reg.window_ref);

      bool sib_sheets_err = false;
      bool sib_has_sheets = ax_window_has_sheets(cand, &sib_sheets_err);
      CGRect sib_frame = CGRectZero;
      bool sib_frame_ok = ax_copy_frame_strict(cand, &sib_frame);
      NSString *sib_rev = read_layout_revision_strict(cand);
      if (sib_sheets_err || sib_has_sheets || !sib_frame_ok
          || !rect_exact_equal(sib_frame, sib_reg.bounds)
          || sib_rev == nil
          || strcmp(sib_rev.UTF8String, sib_reg.layout_revision) != 0) {
        CFRelease(windows_ref);
        CFRelease(app);
        CFRelease(reg.window_ref);
        snprintf(out_validation->detail, sizeof(out_validation->detail), "sibling in-scope window layout revision, sheets, or geometry changed");
        return false;
      }
      matched_scope_count++;
    }

    if (matched_scope_count != expected_scope_count) {
      CFRelease(windows_ref);
      CFRelease(app);
      CFRelease(reg.window_ref);
      snprintf(out_validation->detail, sizeof(out_validation->detail), "in-scope window set membership changed");
      return false;
    }

    char resolve_err[256] = {0};
    AXUIElementRef live_win = resolve_exact_window(
      target_pid,
      win_arr,
      window_index,
      expected_window_title,
      expected_document,
      resolve_err,
      sizeof(resolve_err)
    );
    CFRelease(windows_ref);
    if (live_win == NULL || !CFEqual(live_win, reg.window_ref)) {
      if (live_win != NULL) CFRelease(live_win);
      CFRelease(app);
      CFRelease(reg.window_ref);
      snprintf(out_validation->detail, sizeof(out_validation->detail), "%s", resolve_err[0] ? resolve_err : "AX window identity changed");
      return false;
    }
    CFRelease(reg.window_ref);

    AXUIElementSetMessagingTimeout(live_win, remaining_ax_timeout_seconds(ax_timeout_ms, deadline_ns));
    AXError live_title_err = kAXErrorSuccess;
    AXError live_doc_err = kAXErrorSuccess;
    AXError live_sub_err = kAXErrorSuccess;
    AXError live_min_err = kAXErrorSuccess;
    NSString *live_title = ax_copy_string_strict(live_win, kAXTitleAttribute, &live_title_err) ?: @"";
    NSString *raw_live_doc = ax_copy_string_strict(live_win, kAXDocumentAttribute, &live_doc_err);
    NSString *live_doc = effective_window_document_identity(target_pid, live_win, raw_live_doc) ?: @"";
    if (!ax_optional_string_ok(live_title_err) || !ax_optional_string_ok(live_doc_err)
        || !document_matches_scope(live_doc, allowed_documents, allowed_documents_count)) {
      CFRelease(live_win);
      CFRelease(app);
      snprintf(out_validation->detail, sizeof(out_validation->detail), "live document outside allowedDocuments or unreadable");
      return false;
    }
    NSString *live_subrole = ax_copy_string_strict(live_win, kAXSubroleAttribute, &live_sub_err) ?: @"";
    bool minimized = false;
    bool minimized_ok = ax_copy_bool_strict_err(live_win, kAXMinimizedAttribute, &minimized, &live_min_err);
    bool sheets_err = false;
    bool has_sheets = ax_window_has_sheets(live_win, &sheets_err);
    CGRect live_ax_frame = CGRectZero;
    uint32_t live_cg_id = ax_window_cg_id(live_win);
    bool ax_frame_ok = ax_copy_frame_strict(live_win, &live_ax_frame);
    NSString *live_rev_pre = read_layout_revision_strict(live_win);

    if (!ax_optional_string_ok(live_sub_err)
        || !ax_optional_string_ok(live_min_err)
        || (live_subrole.length > 0 && ![live_subrole isEqualToString:@"AXStandardWindow"])
        || (minimized_ok && minimized)
        || has_sheets || sheets_err || !ax_frame_ok
        || live_cg_id != expected_cg_window_id
        || !rect_exact_equal(live_ax_frame, expected_bounds)
        || live_rev_pre == nil
        || strcmp(live_rev_pre.UTF8String, reg.layout_revision) != 0) {
      CFRelease(live_win);
      CFRelease(app);
      snprintf(out_validation->detail, sizeof(out_validation->detail), "live AX window state, layout revision, sheets, cgWindowId, or exact geometry drifted");
      return false;
    }

    /* Re-audit live child classification, visual cue, and protected masks with ZERO value reads. */
    AssistWindowVisualAudit live_audit;
    memset(&live_audit, 0, sizeof(live_audit));
    live_audit.enumeration_complete = true;
    live_audit.window_bounds = live_ax_frame;
    NSMutableArray *live_cues = [NSMutableArray array];
    NSMutableArray *live_masks = [NSMutableArray array];
    audit_window_visual_layout_only(
      live_win,
      0,
      max_nodes,
      expected_revocation_seq,
      deadline_ns,
      live_cues,
      live_masks,
      &live_audit
    );
    NSString *live_rev_post = capture_deadline_or_revoked(expected_revocation_seq, deadline_ns)
      ? nil
      : read_layout_revision_strict(live_win);
    CFRelease(live_win);
    CFRelease(app);

    char live_digest[65] = {0};
    if (!live_audit.enumeration_complete
        || live_audit.unknown_child_encountered
        || live_audit.missing_mask_geometry
        || live_audit.has_sheets_or_overlays
        || live_rev_post == nil
        || ![live_rev_post isEqualToString:live_rev_pre]
        || !compute_window_layout_digest(live_cg_id, live_title, live_doc, live_rev_post, live_ax_frame, &live_audit, live_cues, live_masks, live_digest, sizeof(live_digest))
        || strcmp(live_digest, reg.layout_digest) != 0) {
      snprintf(out_validation->detail, sizeof(out_validation->detail), "live AX child layout, layout revision, visual cue, or protected mask geometry changed");
      return false;
    }
    out_validation->ax_identity_valid = true;
    strlcpy(out_validation->layout_digest, live_digest, sizeof(out_validation->layout_digest));
    strlcpy(out_validation->layout_revision, live_rev_post.UTF8String, sizeof(out_validation->layout_revision));

    if (capture_deadline_or_revoked(expected_revocation_seq, deadline_ns)) {
      snprintf(out_validation->detail, sizeof(out_validation->detail), "revoked or deadline exceeded before CGWindowList check");
      return false;
    }

    /* Verify exact CG window record: owner PID, layer 0, onscreen, opaque, exact matching bounds. */
    CFArrayRef self_list = CGWindowListCopyWindowInfo(
      kCGWindowListOptionIncludingWindow,
      (CGWindowID)expected_cg_window_id
    );
    if (self_list == NULL || CFArrayGetCount(self_list) != 1) {
      if (self_list != NULL) CFRelease(self_list);
      snprintf(out_validation->detail, sizeof(out_validation->detail), "CGWindowList lookup failed for target window");
      return false;
    }
    NSDictionary *win_info = (__bridge NSDictionary *)CFArrayGetValueAtIndex(self_list, 0);
    NSNumber *owner_pid = win_info[(__bridge NSString *)kCGWindowOwnerPID];
    NSNumber *layer = win_info[(__bridge NSString *)kCGWindowLayer];
    NSNumber *onscreen = win_info[(__bridge NSString *)kCGWindowIsOnscreen];
    NSNumber *alpha = win_info[(__bridge NSString *)kCGWindowAlpha];
    NSDictionary *bounds_dict = win_info[(__bridge NSString *)kCGWindowBounds];
    CGRect cg_bounds = CGRectZero;
    bool cg_bounds_ok = (bounds_dict != nil)
      && CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds_dict, &cg_bounds);
    CFRelease(self_list);

    if (owner_pid == nil || owner_pid.intValue != target_pid
        || (layer != nil && layer.intValue != 0)
        || (onscreen != nil && !onscreen.boolValue)
        || (alpha != nil && alpha.doubleValue < 0.99)
        || !cg_bounds_ok
        || !rect_exact_equal(cg_bounds, expected_bounds)) {
      snprintf(out_validation->detail, sizeof(out_validation->detail), "CGWindowList ownership, visibility, or exact bounds mismatch");
      return false;
    }

    /* Require single unambiguous display covering the window; reject cross-display straddling or display changes. */
    CGDirectDisplayID displays[4] = {0};
    uint32_t display_count = 0;
    CGError disp_err = CGGetDisplaysWithRect(cg_bounds, 4, displays, &display_count);
    if (disp_err != kCGErrorSuccess || display_count != 1 || displays[0] == 0) {
      snprintf(out_validation->detail, sizeof(out_validation->detail), "window does not reside on a single unambiguous display");
      return false;
    }
    if (expected_display_id != 0 && displays[0] != expected_display_id) {
      snprintf(out_validation->detail, sizeof(out_validation->detail), "window moved to a different display");
      return false;
    }
    double scale = display_backing_scale(displays[0]);
    if (!isfinite(scale) || scale <= 0.0) {
      snprintf(out_validation->detail, sizeof(out_validation->detail), "unable to determine exact display backing scale");
      return false;
    }

    if (capture_deadline_or_revoked(expected_revocation_seq, deadline_ns)) {
      snprintf(out_validation->detail, sizeof(out_validation->detail), "revoked or deadline exceeded before overlay check");
      return false;
    }

    /* Exclude any overlapping window above target window; fail closed on missing/unparseable overlay bounds. */
    CFArrayRef above_list = CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenAboveWindow | kCGWindowListExcludeDesktopElements,
      (CGWindowID)expected_cg_window_id
    );
    if (above_list == NULL) {
      snprintf(out_validation->detail, sizeof(out_validation->detail), "failed to inspect windows above target window");
      return false;
    }
    bool overlay_found = false;
    CFIndex above_count = CFArrayGetCount(above_list);
    for (CFIndex i = 0; i < above_count; i++) {
      NSDictionary *info = (__bridge NSDictionary *)CFArrayGetValueAtIndex(above_list, i);
      NSNumber *a_alpha = info[(__bridge NSString *)kCGWindowAlpha];
      if (a_alpha != nil && a_alpha.doubleValue <= 0.0) continue;
      NSDictionary *a_bounds_dict = info[(__bridge NSString *)kCGWindowBounds];
      CGRect a_bounds = CGRectZero;
      if (a_bounds_dict == nil
          || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)a_bounds_dict, &a_bounds)
          || !isfinite(a_bounds.origin.x) || !isfinite(a_bounds.origin.y)
          || !isfinite(a_bounds.size.width) || !isfinite(a_bounds.size.height)) {
        /* Fail closed on ambiguous visible above-window with missing or unreadable bounds. */
        overlay_found = true;
        break;
      }
      if (CGRectIntersectsRect(a_bounds, crop_rect)) {
        overlay_found = true;
        break;
      }
    }
    CFRelease(above_list);

    if (overlay_found) {
      out_validation->has_overlay_above = true;
      snprintf(out_validation->detail, sizeof(out_validation->detail), "overlay, menu, sheet, or other window overlaps crop");
      return false;
    }

    if (capture_deadline_or_revoked(expected_revocation_seq, deadline_ns)) {
      snprintf(out_validation->detail, sizeof(out_validation->detail), "revoked or deadline exceeded after window validation");
      return false;
    }

    out_validation->ok = true;
    out_validation->cg_window_id = expected_cg_window_id;
    out_validation->display_id = (uint32_t)displays[0];
    out_validation->point_pixel_scale = scale;
    out_validation->window_x = cg_bounds.origin.x;
    out_validation->window_y = cg_bounds.origin.y;
    out_validation->window_width = cg_bounds.size.width;
    out_validation->window_height = cg_bounds.size.height;
    snprintf(out_validation->detail, sizeof(out_validation->detail), "window validated for capture");
    return true;
  }
}

static void find_matching_highlight_control(
  AXUIElementRef element,
  int depth,
  NSString *target_id,
  NSString *target_title,
  NSString *target_role,
  int *match_count,
  AXUIElementRef *out_match
) {
  if (element == NULL || depth > 16) return;
  NSString *role = ax_copy_string(element, kAXRoleAttribute) ?: @"";
  NSString *subrole = ax_copy_string(element, kAXSubroleAttribute) ?: @"";
  NSString *identifier = ax_copy_string(element, kAXIdentifierAttribute) ?: @"";
  if (is_secure_control(role, subrole, identifier)) return;

  bool role_ok = (target_role.length == 0 || [role isEqualToString:target_role]);
  bool id_match = (target_id.length > 0 && [identifier isEqualToString:target_id]);
  NSString *title = ax_copy_string(element, kAXTitleAttribute) ?: @"";
  bool title_match = (target_id.length == 0 && target_title.length > 0 && [title isEqualToString:target_title]);
  if (role_ok && (id_match || title_match)) {
    (*match_count)++;
    if (*match_count == 1 && out_match != NULL) {
      CFRetain(element);
      *out_match = element;
    }
  }

  CFTypeRef children_ref = NULL;
  if (AXUIElementCopyAttributeValue(element, kAXChildrenAttribute, &children_ref) == kAXErrorSuccess && children_ref != NULL) {
    if (CFGetTypeID(children_ref) == CFArrayGetTypeID()) {
      CFArrayRef arr = (CFArrayRef)children_ref;
      CFIndex cnt = CFArrayGetCount(arr);
      for (CFIndex i = 0; i < cnt; i++) {
        AXUIElementRef child = (AXUIElementRef)CFArrayGetValueAtIndex(arr, i);
        find_matching_highlight_control(child, depth + 1, target_id, target_title, target_role, match_count, out_match);
      }
    }
    CFRelease(children_ref);
  }
}

bool assist_resolve_control_highlight(
  int32_t target_pid,
  const char *element_token,
  const char *control_identifier,
  const char *control_title,
  const char *control_role,
  int32_t window_index,
  const char *expected_window_title,
  const char *expected_document,
  const char * const *allowed_documents,
  size_t allowed_documents_count,
  int32_t ax_timeout_ms,
  AssistControlHighlightTarget *out_target
) {
  if (out_target == NULL) return false;
  memset(out_target, 0, sizeof(*out_target));

  @autoreleasepool {
    if (!AXIsProcessTrusted() || target_pid <= 0) {
      snprintf(out_target->detail, sizeof(out_target->detail), "missing Accessibility trust or invalid target PID");
      return false;
    }

    AXUIElementRef app = AXUIElementCreateApplication(target_pid);
    float timeout_sec = (float)ax_timeout_ms / 1000.0f;
    if (timeout_sec <= 0.05f) timeout_sec = 0.5f;
    AXUIElementSetMessagingTimeout(app, timeout_sec);

    AXUIElementRef matched_win = NULL;
    AXUIElementRef matched_ctrl = NULL;

    /* Fast path: exact observed elementToken bound to target_pid from latest observation. */
    if (element_token != NULL && element_token[0] != '\0') {
      AssistObservedControlEntry obs;
      memset(&obs, 0, sizeof(obs));
      if (lookup_observed_control(
            element_token,
            target_pid,
            window_index,
            expected_window_title,
            expected_document,
            control_identifier,
            &obs)) {
        matched_win = obs.window_ref;
        matched_ctrl = obs.control_ref;
      }
    }

    if (matched_win == NULL || matched_ctrl == NULL) {
      if (matched_win != NULL) { CFRelease(matched_win); matched_win = NULL; }
      if (matched_ctrl != NULL) { CFRelease(matched_ctrl); matched_ctrl = NULL; }

      CFTypeRef windows_ref = NULL;
      AXError win_err = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute, &windows_ref);
      if (win_err != kAXErrorSuccess || windows_ref == NULL || CFGetTypeID(windows_ref) != CFArrayGetTypeID()) {
        if (windows_ref != NULL) CFRelease(windows_ref);
        CFRelease(app);
        snprintf(out_target->detail, sizeof(out_target->detail), "unable to enumerate target AX windows");
        return false;
      }
      CFArrayRef win_arr = (CFArrayRef)windows_ref;
      CFIndex win_count = CFArrayGetCount(win_arr);
      if (win_count <= 0) {
        CFRelease(windows_ref);
        CFRelease(app);
        snprintf(out_target->detail, sizeof(out_target->detail), "target app has no open windows");
        return false;
      }

      NSString *target_id = control_identifier ? [NSString stringWithUTF8String:control_identifier] : @"";
      NSString *target_title = control_title ? [NSString stringWithUTF8String:control_title] : @"";
      NSString *target_role = control_role ? [NSString stringWithUTF8String:control_role] : @"";
      NSString *exp_title = expected_window_title ? [NSString stringWithUTF8String:expected_window_title] : @"";
      NSString *exp_doc = expected_document ? [NSString stringWithUTF8String:expected_document] : @"";

      if (window_index >= 0 && window_index < (int32_t)win_count && (exp_title.length > 0 || exp_doc.length > 0)) {
        char res_err[256] = {0};
        matched_win = resolve_exact_window(target_pid, win_arr, window_index, expected_window_title, expected_document, res_err, sizeof(res_err));
      }

      if (matched_win != NULL) {
        int m_count = 0;
        if ([target_role isEqualToString:@"AXMenuItem"] || [target_id hasPrefix:@"menubar:"]) {
          find_matching_menubar_control(app, target_id, target_title, &m_count, &matched_ctrl);
        } else {
          find_matching_highlight_control(matched_win, 0, target_id, target_title, target_role, &m_count, &matched_ctrl);
        }
        if (m_count != 1) {
          out_target->ambiguous = (m_count > 1);
          if (matched_ctrl != NULL) { CFRelease(matched_ctrl); matched_ctrl = NULL; }
          CFRelease(matched_win);
          matched_win = NULL;
          CFRelease(windows_ref);
          CFRelease(app);
          snprintf(out_target->detail, sizeof(out_target->detail), "%s", m_count > 1 ? "ambiguous control matches in window" : "target control not found in window");
          return false;
        }
      } else {
        int total_matches = 0;
        for (CFIndex i = 0; i < win_count; i++) {
          AXUIElementRef cand_win = (AXUIElementRef)CFArrayGetValueAtIndex(win_arr, i);
          NSString *raw_c_doc = ax_copy_string(cand_win, kAXDocumentAttribute);
          NSString *c_doc = effective_window_document_identity(target_pid, cand_win, raw_c_doc) ?: @"";
          if (!document_matches_scope(c_doc, allowed_documents, allowed_documents_count)) continue;
          if (exp_title.length > 0) {
            NSString *c_title = ax_copy_string(cand_win, kAXTitleAttribute) ?: @"";
            if (![c_title isEqualToString:exp_title]) continue;
          }
          int w_matches = 0;
          AXUIElementRef w_ctrl = NULL;
          find_matching_highlight_control(cand_win, 0, target_id, target_title, target_role, &w_matches, &w_ctrl);
          if (w_matches > 0) {
            total_matches += w_matches;
            if (total_matches == 1 && w_ctrl != NULL) {
              matched_win = (AXUIElementRef)CFRetain(cand_win);
              matched_ctrl = w_ctrl;
            } else if (w_ctrl != NULL) {
              CFRelease(w_ctrl);
            }
          }
        }
        if (total_matches != 1 || matched_win == NULL || matched_ctrl == NULL) {
          if (matched_ctrl != NULL) CFRelease(matched_ctrl);
          if (matched_win != NULL) CFRelease(matched_win);
          CFRelease(windows_ref);
          CFRelease(app);
          out_target->ambiguous = (total_matches > 1);
          snprintf(out_target->detail, sizeof(out_target->detail), "%s", total_matches > 1 ? "ambiguous control across multiple windows" : "target control not found");
          return false;
        }
      }
      CFRelease(windows_ref);
    }

    NSString *raw_win_doc = ax_copy_string(matched_win, kAXDocumentAttribute);
    NSString *win_doc = effective_window_document_identity(target_pid, matched_win, raw_win_doc) ?: @"";
    if (!document_matches_scope(win_doc, allowed_documents, allowed_documents_count)) {
      CFRelease(matched_ctrl);
      CFRelease(matched_win);
      CFRelease(app);
      snprintf(out_target->detail, sizeof(out_target->detail), "target window document is outside allowedDocuments");
      return false;
    }

    /* Security check: never highlight or inspect value of secure controls. */
    NSString *ctrl_role = ax_copy_string(matched_ctrl, kAXRoleAttribute) ?: @"";
    NSString *ctrl_subrole = ax_copy_string(matched_ctrl, kAXSubroleAttribute) ?: @"";
    NSString *ctrl_id = ax_copy_string(matched_ctrl, kAXIdentifierAttribute) ?: @"";
    if (is_secure_control(ctrl_role, ctrl_subrole, ctrl_id)) {
      CFRelease(matched_ctrl);
      CFRelease(matched_win);
      CFRelease(app);
      snprintf(out_target->detail, sizeof(out_target->detail), "refused secure control");
      return false;
    }

    CGRect win_frame = CGRectZero;
    CGRect ctrl_frame = CGRectZero;
    bool got_win_frame = ax_copy_frame_strict(matched_win, &win_frame);
    bool got_ctrl_frame = ax_copy_frame_strict(matched_ctrl, &ctrl_frame);
    if (!got_ctrl_frame && [ctrl_role isEqualToString:@"AXMenuItem"]) {
      CGRect bar_frame = CGRectZero;
      if (ax_menubar_contains_exact_element(app, matched_ctrl, NULL, NULL, &bar_frame)
          && bar_frame.size.width > 0 && bar_frame.size.height > 0) {
        ctrl_frame = bar_frame;
        got_ctrl_frame = true;
      }
    }
    uint32_t cg_win_id = ax_window_cg_id(matched_win);

    /* Local boolean emptiness check for Guide me milestone confirmation (ZERO raw values exported!). */
    bool is_empty = false;
    if (is_supported_editable_role(ctrl_role)) {
      NSString *val = ax_copy_string(matched_ctrl, kAXValueAttribute);
      if (val == nil || [[val stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] length] == 0) {
        is_empty = true;
      }
    }

    CFRelease(matched_ctrl);
    CFRelease(matched_win);
    CFRelease(app);

    if (!got_win_frame || !got_ctrl_frame || win_frame.size.width <= 0 || win_frame.size.height <= 0
        || ctrl_frame.size.width <= 0 || ctrl_frame.size.height <= 0) {
      snprintf(out_target->detail, sizeof(out_target->detail), "target window or control bounds unavailable");
      return false;
    }

    /* Check single display and z-order occlusion (ignoring our own helper overlay/bar windows). */
    uint32_t display_id = 0;
    CGDirectDisplayID displays[4] = {0};
    uint32_t display_count = 0;
    if (CGGetDisplaysWithRect(win_frame, 4, displays, &display_count) == kCGErrorSuccess && display_count >= 1) {
      display_id = (uint32_t)displays[0];
    }

    bool occluded = false;
    if (cg_win_id != 0) {
      pid_t self_pid = getpid();
      CFArrayRef above_list = CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenAboveWindow | kCGWindowListExcludeDesktopElements,
        (CGWindowID)cg_win_id
      );
      if (above_list != NULL) {
        CFIndex above_count = CFArrayGetCount(above_list);
        for (CFIndex i = 0; i < above_count; i++) {
          NSDictionary *info = (__bridge NSDictionary *)CFArrayGetValueAtIndex(above_list, i);
          NSNumber *a_pid = info[(__bridge NSString *)kCGWindowOwnerPID];
          if (a_pid != nil && a_pid.intValue == (int)self_pid) continue;
          NSNumber *a_alpha = info[(__bridge NSString *)kCGWindowAlpha];
          if (a_alpha != nil && a_alpha.doubleValue <= 0.0) continue;
          NSDictionary *a_bounds_dict = info[(__bridge NSString *)kCGWindowBounds];
          CGRect a_bounds = CGRectZero;
          if (a_bounds_dict != nil
              && CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)a_bounds_dict, &a_bounds)
              && CGRectIntersectsRect(a_bounds, ctrl_frame)) {
            occluded = true;
            break;
          }
        }
        CFRelease(above_list);
      }
    }

    out_target->ok = true;
    out_target->ambiguous = false;
    out_target->occluded = occluded;
    out_target->field_is_empty = is_empty;
    out_target->cg_window_id = cg_win_id;
    out_target->display_id = display_id;
    out_target->window_x = win_frame.origin.x;
    out_target->window_y = win_frame.origin.y;
    out_target->window_width = win_frame.size.width;
    out_target->window_height = win_frame.size.height;
    out_target->target_x = ctrl_frame.origin.x;
    out_target->target_y = ctrl_frame.origin.y;
    out_target->target_width = ctrl_frame.size.width;
    out_target->target_height = ctrl_frame.size.height;
    snprintf(out_target->detail, sizeof(out_target->detail), "%s", occluded ? "target control occluded" : "control highlight resolved");
    return true;
  }
}
