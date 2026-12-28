#ifndef OCTOPUS_ASSIST_CORE_H
#define OCTOPUS_ASSIST_CORE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>

#ifdef __cplusplus
extern "C" {
#endif

#define ASSIST_READY_FRAME_SIZE 32
#define ASSIST_PROTOCOL_VERSION 1
#define ASSIST_PATH_MAX 4096

#define ASSIST_FRAME_TYPE_JSON 1
#define ASSIST_FRAME_TYPE_HEARTBEAT 2
#define ASSIST_FRAME_TYPE_SHUTDOWN 3

typedef enum {
  ASSIST_SIGNING_INTERNAL_ADHOC = 1,
  ASSIST_SIGNING_PUBLIC_DEVELOPER_ID = 2,
  ASSIST_SIGNING_UPSTREAM_NODE = 3,
} AssistSigningMode;

typedef struct {
  int32_t pid;
  int32_t ppid;
  int32_t pgid;
  uint32_t uid;
  uint64_t start_sec;
  uint64_t start_usec;
  char path[ASSIST_PATH_MAX];
  bool ok;
} AssistProcessInfo;

typedef struct {
  bool valid;
  bool is_adhoc;
  bool has_hardened_runtime;
  bool has_timestamp;
  uint32_t flags;
  char identifier[256];
  char team_id[64];
  char cdhash_hex[128];
  char error[512];
} AssistCodeSignInfo;

typedef struct {
  bool accessibility;
  bool screen_recording;
  bool input_monitoring;
} AssistPermissions;

typedef enum {
  ASSIST_CONTROL_NONE = 0,
  ASSIST_CONTROL_STOP = 1,
  ASSIST_CONTROL_BAR_CLOSE = 2,
  ASSIST_CONTROL_EMERGENCY_SHORTCUT = 3,
  ASSIST_CONTROL_TAKEOVER = 4,
  ASSIST_CONTROL_START = 5,
  ASSIST_CONTROL_RESUME = 6,
  ASSIST_CONTROL_NEXT = 7,
  ASSIST_CONTROL_DISAMBIGUATE = 8,
  ASSIST_CONTROL_RECOVERY = 9,
  ASSIST_CONTROL_PTT = 10,
  ASSIST_CONTROL_VOICE_CANCEL = 11,
} AssistControlKind;

typedef enum {
  ASSIST_INPUT_ALLOW_PASSTHROUGH = 0,
  ASSIST_INPUT_REVOKE_TERMINATE = 1,
  ASSIST_INPUT_REVOKE_PAUSE = 2,
  ASSIST_INPUT_GRANT_ACCEPTED = 3,
  ASSIST_INPUT_GRANT_REJECTED = 4,
  ASSIST_INPUT_TARGET_INTERFERENCE = 5,
  ASSIST_INPUT_OTHER_APP_BENIGN = 6,
  ASSIST_INPUT_HELPER_CONTROL = 7,
} AssistInputDecision;

typedef enum {
  ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION = 0,
  ASSIST_EDIT_REFUSED_FOCUSED = 1,
  ASSIST_EDIT_REFUSED_QUIET_PERIOD = 2,
  ASSIST_EDIT_REFUSED_VALUE_CHANGED = 3,
  ASSIST_EDIT_REFUSED_REVOKED = 4,
  ASSIST_EDIT_VERIFIED = 5,
  ASSIST_EDIT_READBACK_MISMATCH = 6,
  ASSIST_EDIT_READBACK_TIMEOUT = 7,
  ASSIST_EDIT_REVOKED_AFTER_SUBMISSION = 8,
  ASSIST_EDIT_AX_ERROR = 9,
} AssistEditOutcome;

typedef enum {
  ASSIST_UI_ACTION_PRESS = 1,
  ASSIST_UI_ACTION_TOGGLE = 2,
  ASSIST_UI_ACTION_SELECT = 3,
} AssistUiActionType;

typedef enum {
  ASSIST_UI_EFFECT_NONE = 0,
  ASSIST_UI_EFFECT_DISCLOSURE_EXPANDED_FLIP = 1,
  ASSIST_UI_EFFECT_IN_SCOPE_WINDOW_OPENED = 2,
  ASSIST_UI_EFFECT_TARGET_CONTROL_APPEARED = 3,
  ASSIST_UI_EFFECT_TARGET_CONTROL_DISAPPEARED = 4,
  ASSIST_UI_EFFECT_IN_WINDOW_ITEM_CREATED = 5,
} AssistUiExpectedEffect;

typedef enum {
  ASSIST_UI_REFUSED_BEFORE_SUBMISSION = 0,
  ASSIST_UI_REFUSED_REQUIRES_USER_CLICK = 1,
  ASSIST_UI_REFUSED_QUIET_PERIOD = 2,
  ASSIST_UI_REFUSED_PRECONDITION = 3,
  ASSIST_UI_REFUSED_REVOKED = 4,
  ASSIST_UI_VERIFIED = 5,
  ASSIST_UI_VERIFY_TIMEOUT = 6,
  ASSIST_UI_REVOKED_AFTER_SUBMISSION = 7,
  ASSIST_UI_AX_ERROR = 8,
} AssistUiActionOutcome;

typedef enum {
  ASSIST_PAUSE_ORIGIN_NONE = 0,
  ASSIST_PAUSE_ORIGIN_OBSERVER = 1,
  ASSIST_PAUSE_ORIGIN_TAKEOVER = 2,
} AssistPauseOriginKind;

typedef enum {
  ASSIST_STOP_ORIGIN_NONE = 0,
  ASSIST_STOP_ORIGIN_EMERGENCY_KEY = 1,
  ASSIST_STOP_ORIGIN_API = 2,
  ASSIST_STOP_ORIGIN_OWNERSHIP_LOSS = 3,
} AssistStopOriginKind;

typedef struct {
  uint64_t revocation_seq;
  bool stop_flag;
  bool paused_flag;
  bool ownership_lost_flag;
  bool tap_healthy;
  uint64_t last_target_input_ns;
  uint64_t last_revocation_latency_ns;
  uint64_t pause_origin_ns;
  uint64_t pause_origin_seq;
  uint32_t pause_origin_kind;
  uint64_t stop_origin_ns;
  uint64_t stop_origin_seq;
  uint32_t stop_origin_kind;
} AssistObserverSnapshot;

uint64_t assist_monotonic_ns(void);
void assist_zero_memory(void *ptr, size_t len);
bool assist_get_process_info(int32_t pid, AssistProcessInfo *out_info);
bool assist_verify_codesign_path(
  const char *path,
  AssistSigningMode mode,
  const char *expected_team_id,
  AssistCodeSignInfo *out_info
);
bool assist_verify_codesign_pid(
  int32_t pid,
  AssistSigningMode mode,
  const char *expected_team_id,
  AssistCodeSignInfo *out_info
);
bool assist_verify_lock_fd(int fd, const char *expected_path, char *err_buf, size_t err_len);

bool assist_create_worker_channel(
  int *out_helper_sock,
  int *out_worker_sock,
  int *out_secret_read_fd,
  int *out_secret_write_fd
);

bool assist_spawn_worker(
  const char *node_path,
  char *const argv[],
  char *const envp[],
  const int *inherited_fds,
  size_t inherited_count,
  int32_t target_pgid,
  int32_t *out_child_pid,
  char *err_buf,
  size_t err_len
);

bool assist_read_ready_and_verify_peer(
  int helper_sock,
  int32_t expected_pid,
  uint64_t expected_start_sec,
  uint64_t expected_start_usec,
  int32_t expected_pgid,
  const char *expected_path,
  AssistSigningMode mode,
  const char *expected_team_id,
  int32_t timeout_ms,
  uint32_t *out_protocol_version,
  uint64_t *out_seq,
  char *err_buf,
  size_t err_len
);

bool assist_write_secret_and_close(
  int secret_write_fd,
  uint8_t *secret_buf,
  size_t secret_len,
  char *err_buf,
  size_t err_len
);

bool assist_send_frame(
  int sock_fd,
  uint64_t seq,
  uint16_t frame_type,
  const uint8_t *payload,
  uint32_t payload_len,
  int32_t timeout_ms
);

bool assist_recv_frame(
  int sock_fd,
  uint64_t expected_seq,
  uint16_t *out_frame_type,
  uint8_t **out_payload,
  uint32_t *out_payload_len,
  int32_t timeout_ms
);

typedef struct {
  uint8_t hdr[18];
  size_t hdr_read;
  uint16_t frame_type;
  uint32_t payload_len;
  uint8_t *payload;
  size_t payload_read;
} AssistFrameReadState;

typedef enum {
  ASSIST_FRAME_RECV_OK = 0,
  ASSIST_FRAME_RECV_WOKEN = 1,
  ASSIST_FRAME_RECV_TIMEOUT = 2,
  ASSIST_FRAME_RECV_CLOSED_OR_INVALID = 3
} AssistFrameRecvStatus;

void assist_frame_read_state_reset(AssistFrameReadState *state);

AssistFrameRecvStatus assist_recv_frame_wakeable_buffered_status(
  int sock_fd,
  int wake_fd,
  uint64_t expected_seq,
  AssistFrameReadState *state,
  uint16_t *out_frame_type,
  uint8_t **out_payload,
  uint32_t *out_payload_len,
  int32_t timeout_ms
);

bool assist_recv_frame_wakeable_buffered(
  int sock_fd,
  int wake_fd,
  uint64_t expected_seq,
  AssistFrameReadState *state,
  uint16_t *out_frame_type,
  uint8_t **out_payload,
  uint32_t *out_payload_len,
  int32_t timeout_ms,
  bool *out_woken
);

bool assist_recv_frame_wakeable(
  int sock_fd,
  int wake_fd,
  uint64_t expected_seq,
  uint16_t *out_frame_type,
  uint8_t **out_payload,
  uint32_t *out_payload_len,
  int32_t timeout_ms,
  bool *out_woken
);

/* Wait for either sock_fd readability (1), wake_fd readability after draining (2), timeout (0), or error/HUP (-1). */
int assist_poll_socket_or_wake(int sock_fd, int wake_fd, int32_t timeout_ms);
/* Non-destructively inspect readable bytes queued on sock_fd (>= 0), or -1 on error/HUP. */
int32_t assist_peek_socket_queued_bytes(int sock_fd);
/* Clear FD_CLOEXEC on an inherited descriptor before execv in --setpgid-exec. */
bool assist_clear_cloexec(int fd);

void assist_free_buffer(void *ptr);

/* AX & EventTap & Permissions (-O3 Objective-C core) */
void assist_check_permissions(AssistPermissions *out_perms);
char *assist_list_windows_json(int32_t filter_pid);

bool assist_probe_ancestor_ax_liveness(
  int32_t target_pid,
  uint64_t expected_start_sec,
  uint64_t expected_start_usec,
  const char *expected_path,
  int32_t timeout_ms
);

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
);

bool assist_observer_start(int32_t target_app_pid, bool enable_emergency_shortcut);
void assist_observer_stop(void);
void assist_observer_set_ptt_shortcut(int32_t keycode, uint64_t required_cg_modifier_mask, bool enabled);
void assist_observer_set_escape_cancel_armed(bool armed);
bool assist_classify_hotkey_exemption(int64_t cg_event_type, int64_t keycode, uint64_t cg_flags);
void assist_observer_trigger_stop(void);
void assist_observer_trigger_takeover(void);
bool assist_observer_resume(void);
void assist_observer_trigger_ownership_loss(void);
void assist_observer_snapshot(AssistObserverSnapshot *out_snapshot);

char *assist_collect_app_controls_json(
  int32_t target_pid,
  int32_t ax_timeout_ms,
  int32_t max_nodes,
  uint64_t *out_secure_reads_attempted
);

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
);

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
);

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
);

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
);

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
);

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
);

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
);

typedef struct {
  bool ok;
  uint32_t cg_window_id;
  uint32_t display_id;
  double point_pixel_scale;
  double window_x;
  double window_y;
  double window_width;
  double window_height;
  bool has_overlay_above;
  bool ax_identity_valid;
  bool screen_recording_granted;
  bool accessibility_granted;
  char layout_digest[65];
  char layout_revision[64];
  char detail[256];
} AssistCaptureWindowValidation;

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
);

typedef struct {
  bool ok;
  bool ambiguous;
  bool occluded;
  bool field_is_empty;
  uint32_t cg_window_id;
  uint32_t display_id;
  double window_x;
  double window_y;
  double window_width;
  double window_height;
  double target_x;
  double target_y;
  double target_width;
  double target_height;
  char detail[256];
} AssistControlHighlightTarget;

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
);

#ifdef __cplusplus
}
#endif

#endif /* OCTOPUS_ASSIST_CORE_H */
