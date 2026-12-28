#define __STDC_WANT_LIB_EXT1__ 1
#include "assist_core.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/ucred.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>

#ifndef LOCAL_PEERTOKEN
#define LOCAL_PEERTOKEN 0x006
#endif

#ifndef LOCAL_PEERPID
#define LOCAL_PEERPID 0x002
#endif

#ifndef SOL_LOCAL
#define SOL_LOCAL 0
#endif

#ifndef kSecCodeSignatureAdhoc
#define kSecCodeSignatureAdhoc 0x0002
#endif

#ifndef kSecCodeSignatureRuntime
#define kSecCodeSignatureRuntime 0x10000
#endif

static const uint8_t READY_MAGIC[4] = {'O', 'C', 'T', 'A'};
static const uint8_t FRAME_MAGIC[4] = {'O', 'C', 'F', 'R'};

uint64_t assist_monotonic_ns(void) {
  return clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
}

void assist_zero_memory(void *ptr, size_t len) {
  if (ptr == NULL || len == 0) return;
  memset_s(ptr, len, 0, len);
}

static void write_err(char *buf, size_t len, const char *msg) {
  if (buf == NULL || len == 0) return;
  snprintf(buf, len, "%s", msg ? msg : "unknown error");
}

bool assist_get_process_info(int32_t pid, AssistProcessInfo *out_info) {
  if (out_info == NULL || pid <= 0) return false;
  memset(out_info, 0, sizeof(*out_info));
  struct proc_bsdinfo bsd;
  int ret = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bsd, (int)sizeof(bsd));
  if (ret != (int)sizeof(bsd)) {
    return false;
  }
  int path_ret = proc_pidpath(pid, out_info->path, sizeof(out_info->path));
  if (path_ret <= 0) {
    return false;
  }
  out_info->pid = pid;
  out_info->ppid = (int32_t)bsd.pbi_ppid;
  out_info->pgid = (int32_t)bsd.pbi_pgid;
  out_info->uid = bsd.pbi_uid;
  out_info->start_sec = bsd.pbi_start_tvsec;
  out_info->start_usec = bsd.pbi_start_tvusec;
  out_info->ok = true;
  return true;
}

static void copy_cfstring(CFStringRef str, char *dest, size_t dest_len) {
  if (dest == NULL || dest_len == 0) return;
  dest[0] = '\0';
  if (str == NULL) return;
  CFStringGetCString(str, dest, (CFIndex)dest_len, kCFStringEncodingUTF8);
}

static void format_hex(const uint8_t *bytes, size_t len, char *dest, size_t dest_len) {
  if (dest == NULL || dest_len == 0) return;
  size_t pos = 0;
  for (size_t i = 0; i < len && pos + 2 < dest_len; i++) {
    snprintf(dest + pos, dest_len - pos, "%02x", bytes[i]);
    pos += 2;
  }
  dest[pos] = '\0';
}

static bool evaluate_seccode_info(
  CFDictionaryRef signing_info,
  AssistSigningMode mode,
  const char *expected_team_id,
  AssistCodeSignInfo *out_info
) {
  CFStringRef ident = (CFStringRef)CFDictionaryGetValue(signing_info, kSecCodeInfoIdentifier);
  CFStringRef team = (CFStringRef)CFDictionaryGetValue(signing_info, kSecCodeInfoTeamIdentifier);
  CFNumberRef flags_num = (CFNumberRef)CFDictionaryGetValue(signing_info, kSecCodeInfoFlags);
  CFDataRef cdhash = (CFDataRef)CFDictionaryGetValue(signing_info, kSecCodeInfoUnique);
  CFDateRef ts = (CFDateRef)CFDictionaryGetValue(signing_info, kSecCodeInfoTimestamp);

  copy_cfstring(ident, out_info->identifier, sizeof(out_info->identifier));
  copy_cfstring(team, out_info->team_id, sizeof(out_info->team_id));
  if (flags_num != NULL) {
    uint32_t f = 0;
    CFNumberGetValue(flags_num, kCFNumberSInt32Type, &f);
    out_info->flags = f;
  }
  out_info->is_adhoc = (out_info->flags & kSecCodeSignatureAdhoc) != 0;
  out_info->has_hardened_runtime = (out_info->flags & kSecCodeSignatureRuntime) != 0;
  out_info->has_timestamp = (ts != NULL);
  if (cdhash != NULL) {
    format_hex(CFDataGetBytePtr(cdhash), (size_t)CFDataGetLength(cdhash), out_info->cdhash_hex, sizeof(out_info->cdhash_hex));
  }

  if (mode == ASSIST_SIGNING_INTERNAL_ADHOC) {
    if (out_info->identifier[0] == '\0') {
      write_err(out_info->error, sizeof(out_info->error), "missing signing identifier");
      return false;
    }
    return true;
  }

  if (mode == ASSIST_SIGNING_UPSTREAM_NODE) {
    if (out_info->is_adhoc) {
      write_err(out_info->error, sizeof(out_info->error), "upstream Node binary must not be ad-hoc signed");
      return false;
    }
    if (out_info->team_id[0] == '\0') {
      write_err(out_info->error, sizeof(out_info->error), "upstream Node binary lacks a verified TeamIdentifier");
      return false;
    }
    return true;
  }

  if (mode == ASSIST_SIGNING_PUBLIC_DEVELOPER_ID) {
    if (out_info->is_adhoc) {
      write_err(out_info->error, sizeof(out_info->error), "public release binary must not be ad-hoc signed");
      return false;
    }
    if (!out_info->has_hardened_runtime) {
      write_err(out_info->error, sizeof(out_info->error), "public release binary lacks hardened runtime flag");
      return false;
    }
    if (!out_info->has_timestamp) {
      write_err(out_info->error, sizeof(out_info->error), "public release binary lacks secure timestamp");
      return false;
    }
    if (expected_team_id == NULL || expected_team_id[0] == '\0' || strcmp(out_info->team_id, expected_team_id) != 0) {
      write_err(out_info->error, sizeof(out_info->error), "TeamIdentifier does not match expected Developer ID team");
      return false;
    }
    return true;
  }

  write_err(out_info->error, sizeof(out_info->error), "unknown signing mode");
  return false;
}

bool assist_verify_codesign_path(
  const char *path,
  AssistSigningMode mode,
  const char *expected_team_id,
  AssistCodeSignInfo *out_info
) {
  if (out_info == NULL || path == NULL || path[0] == '\0') return false;
  memset(out_info, 0, sizeof(*out_info));

  CFURLRef url = CFURLCreateFromFileSystemRepresentation(NULL, (const UInt8 *)path, (CFIndex)strlen(path), false);
  if (url == NULL) {
    write_err(out_info->error, sizeof(out_info->error), "failed to construct CFURL for path");
    return false;
  }

  SecStaticCodeRef static_code = NULL;
  OSStatus status = SecStaticCodeCreateWithPath(url, kSecCSDefaultFlags, &static_code);
  CFRelease(url);
  if (status != errSecSuccess || static_code == NULL) {
    snprintf(out_info->error, sizeof(out_info->error), "SecStaticCodeCreateWithPath failed: %d", (int)status);
    return false;
  }

  CFErrorRef cf_err = NULL;
  SecCSFlags verify_flags = (SecCSFlags)(kSecCSStrictValidate | kSecCSCheckAllArchitectures);
  status = SecStaticCodeCheckValidityWithErrors(static_code, verify_flags, NULL, &cf_err);
  if (status != errSecSuccess) {
    snprintf(out_info->error, sizeof(out_info->error), "SecStaticCodeCheckValidity failed: %d", (int)status);
    if (cf_err != NULL) CFRelease(cf_err);
    CFRelease(static_code);
    return false;
  }

  CFDictionaryRef signing_info = NULL;
  status = SecCodeCopySigningInformation(static_code, kSecCSSigningInformation, &signing_info);
  CFRelease(static_code);
  if (status != errSecSuccess || signing_info == NULL) {
    snprintf(out_info->error, sizeof(out_info->error), "SecCodeCopySigningInformation failed: %d", (int)status);
    return false;
  }

  bool ok = evaluate_seccode_info(signing_info, mode, expected_team_id, out_info);
  CFRelease(signing_info);
  out_info->valid = ok;
  return ok;
}

static bool verify_seccode_dynamic(
  SecCodeRef dynamic_code,
  AssistSigningMode mode,
  const char *expected_team_id,
  AssistCodeSignInfo *out_info
) {
  CFErrorRef cf_err = NULL;
  OSStatus status = SecCodeCheckValidityWithErrors(dynamic_code, kSecCSStrictValidate, NULL, &cf_err);
  if (status != errSecSuccess) {
    snprintf(out_info->error, sizeof(out_info->error), "SecCodeCheckValidity failed: %d", (int)status);
    if (cf_err != NULL) CFRelease(cf_err);
    return false;
  }

  SecStaticCodeRef static_code = NULL;
  status = SecCodeCopyStaticCode(dynamic_code, kSecCSDefaultFlags, &static_code);
  if (status != errSecSuccess || static_code == NULL) {
    snprintf(out_info->error, sizeof(out_info->error), "SecCodeCopyStaticCode failed: %d", (int)status);
    return false;
  }

  CFDictionaryRef signing_info = NULL;
  status = SecCodeCopySigningInformation(static_code, kSecCSSigningInformation, &signing_info);
  CFRelease(static_code);
  if (status != errSecSuccess || signing_info == NULL) {
    snprintf(out_info->error, sizeof(out_info->error), "SecCodeCopySigningInformation failed: %d", (int)status);
    return false;
  }

  bool ok = evaluate_seccode_info(signing_info, mode, expected_team_id, out_info);
  CFRelease(signing_info);
  out_info->valid = ok;
  return ok;
}

bool assist_verify_codesign_pid(
  int32_t pid,
  AssistSigningMode mode,
  const char *expected_team_id,
  AssistCodeSignInfo *out_info
) {
  if (out_info == NULL || pid <= 0) return false;
  memset(out_info, 0, sizeof(*out_info));

  CFNumberRef pid_num = CFNumberCreate(NULL, kCFNumberSInt32Type, &pid);
  const void *keys[] = {kSecGuestAttributePid};
  const void *vals[] = {pid_num};
  CFDictionaryRef attrs = CFDictionaryCreate(NULL, keys, vals, 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
  CFRelease(pid_num);

  SecCodeRef guest = NULL;
  OSStatus status = SecCodeCopyGuestWithAttributes(NULL, attrs, kSecCSDefaultFlags, &guest);
  CFRelease(attrs);
  if (status != errSecSuccess || guest == NULL) {
    snprintf(out_info->error, sizeof(out_info->error), "SecCodeCopyGuestWithAttributes(pid) failed: %d", (int)status);
    return false;
  }

  bool ok = verify_seccode_dynamic(guest, mode, expected_team_id, out_info);
  CFRelease(guest);
  return ok;
}

static bool verify_codesign_audit_token(
  const audit_token_t *token,
  AssistSigningMode mode,
  const char *expected_team_id,
  AssistCodeSignInfo *out_info
) {
  if (out_info == NULL || token == NULL) return false;
  memset(out_info, 0, sizeof(*out_info));

  CFDataRef token_data = CFDataCreate(NULL, (const UInt8 *)token, (CFIndex)sizeof(audit_token_t));
  const void *keys[] = {kSecGuestAttributeAudit};
  const void *vals[] = {token_data};
  CFDictionaryRef attrs = CFDictionaryCreate(NULL, keys, vals, 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
  CFRelease(token_data);

  SecCodeRef guest = NULL;
  OSStatus status = SecCodeCopyGuestWithAttributes(NULL, attrs, kSecCSDefaultFlags, &guest);
  CFRelease(attrs);
  if (status != errSecSuccess || guest == NULL) {
    snprintf(out_info->error, sizeof(out_info->error), "SecCodeCopyGuestWithAttributes(audit) failed: %d", (int)status);
    return false;
  }

  bool ok = verify_seccode_dynamic(guest, mode, expected_team_id, out_info);
  CFRelease(guest);
  return ok;
}

bool assist_verify_lock_fd(int fd, const char *expected_path, char *err_buf, size_t err_len) {
  if (fd < 0 || expected_path == NULL || expected_path[0] == '\0') {
    write_err(err_buf, err_len, "invalid lock fd or expected path");
    return false;
  }
  struct stat fd_st;
  struct stat path_st;
  if (fstat(fd, &fd_st) != 0) {
    write_err(err_buf, err_len, "fstat on inherited lease.fd failed");
    return false;
  }
  if (stat(expected_path, &path_st) != 0) {
    write_err(err_buf, err_len, "stat on canonical agent-desktop.lock failed");
    return false;
  }
  if (fd_st.st_dev != path_st.st_dev || fd_st.st_ino != path_st.st_ino) {
    write_err(err_buf, err_len, "lease.fd device/inode does not match canonical agent-desktop.lock");
    return false;
  }

  /* Step 1: A fresh open file description attempting LOCK_SH|LOCK_NB succeeds if the file is
     unlocked OR only LOCK_SH is held. It fails with EWOULDBLOCK only when SOME description
     holds LOCK_EX. */
  int probe_fd = open(expected_path, O_RDONLY | O_CLOEXEC);
  if (probe_fd < 0) {
    write_err(err_buf, err_len, "failed to open canonical lock path for exclusive lock verification");
    return false;
  }
  int sh_rc = flock(probe_fd, LOCK_SH | LOCK_NB);
  int sh_errno = errno;
  if (sh_rc == 0) {
    flock(probe_fd, LOCK_UN);
    close(probe_fd);
    write_err(err_buf, err_len, "canonical agent-desktop.lock is not exclusively locked (unlocked or shared lock)");
    return false;
  }
  close(probe_fd);
  if (sh_errno != EWOULDBLOCK && sh_errno != EAGAIN) {
    write_err(err_buf, err_len, "unexpected error probing exclusive lock state");
    return false;
  }

  /* Step 2: Re-asserting LOCK_EX|LOCK_NB directly on the inherited fd succeeds (0) ONLY when
     THIS open file description itself owns the LOCK_EX; any distinct open file description
     pointing to the same inode fails with EWOULDBLOCK. */
  if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
    write_err(err_buf, err_len, "inherited lease.fd does not itself hold the exclusive canonical lock");
    return false;
  }
  return true;
}

static bool set_nonblock(int fd, bool enabled) {
  int flags = fcntl(fd, F_GETFL);
  if (flags < 0) return false;
  if (enabled) flags |= O_NONBLOCK;
  else flags &= ~O_NONBLOCK;
  return fcntl(fd, F_SETFL, flags) == 0;
}

static bool set_cloexec(int fd, bool enabled) {
  int flags = fcntl(fd, F_GETFD);
  if (flags < 0) return false;
  if (enabled) flags |= FD_CLOEXEC;
  else flags &= ~FD_CLOEXEC;
  return fcntl(fd, F_SETFD, flags) == 0;
}

bool assist_create_worker_channel(
  int *out_helper_sock,
  int *out_worker_sock,
  int *out_secret_read_fd,
  int *out_secret_write_fd
) {
  int sv[2] = {-1, -1};
  int pipefd[2] = {-1, -1};
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) return false;
  if (pipe(pipefd) != 0) {
    close(sv[0]);
    close(sv[1]);
    return false;
  }
  if (!set_cloexec(sv[0], true) || !set_cloexec(sv[1], false)
      || !set_cloexec(pipefd[0], false) || !set_cloexec(pipefd[1], true)
      || !set_nonblock(sv[0], true) || !set_nonblock(pipefd[1], true)) {
    close(sv[0]);
    close(sv[1]);
    close(pipefd[0]);
    close(pipefd[1]);
    return false;
  }
  int no_sigpipe = 1;
  (void)setsockopt(sv[0], SOL_SOCKET, SO_NOSIGPIPE, &no_sigpipe, sizeof(no_sigpipe));
  (void)setsockopt(sv[1], SOL_SOCKET, SO_NOSIGPIPE, &no_sigpipe, sizeof(no_sigpipe));
  *out_helper_sock = sv[0];
  *out_worker_sock = sv[1];
  *out_secret_read_fd = pipefd[0];
  *out_secret_write_fd = pipefd[1];
  return true;
}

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
) {
  if (node_path == NULL || argv == NULL || envp == NULL || out_child_pid == NULL) {
    write_err(err_buf, err_len, "invalid spawn_worker arguments");
    return false;
  }

  posix_spawnattr_t attr;
  posix_spawn_file_actions_t actions;
  if (posix_spawnattr_init(&attr) != 0) {
    write_err(err_buf, err_len, "posix_spawnattr_init failed");
    return false;
  }
  if (posix_spawn_file_actions_init(&actions) != 0) {
    posix_spawnattr_destroy(&attr);
    write_err(err_buf, err_len, "posix_spawn_file_actions_init failed");
    return false;
  }

  sigset_t sigdefault;
  sigemptyset(&sigdefault);
  sigaddset(&sigdefault, SIGPIPE);
  posix_spawnattr_setsigdefault(&attr, &sigdefault);
  short flags = POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGDEF;
  posix_spawnattr_setflags(&attr, flags);
  posix_spawnattr_setpgroup(&attr, (pid_t)(target_pgid > 0 ? target_pgid : getpgrp()));

  /* Keep stdio + explicitly listed inherited descriptors; block all other FDs. */
  posix_spawn_file_actions_addinherit_np(&actions, STDIN_FILENO);
  posix_spawn_file_actions_addinherit_np(&actions, STDOUT_FILENO);
  posix_spawn_file_actions_addinherit_np(&actions, STDERR_FILENO);
  for (size_t i = 0; i < inherited_count; i++) {
    if (inherited_fds[i] >= 0) {
      posix_spawn_file_actions_addinherit_np(&actions, inherited_fds[i]);
    }
  }

  pid_t child_pid = -1;
  int rc = posix_spawn(&child_pid, node_path, &actions, &attr, argv, envp);
  posix_spawn_file_actions_destroy(&actions);
  posix_spawnattr_destroy(&attr);

  if (rc != 0) {
    snprintf(err_buf, err_len, "posix_spawn failed: %s (%d)", strerror(rc), rc);
    return false;
  }
  *out_child_pid = (int32_t)child_pid;
  return true;
}

static bool poll_fd_until(int fd, short events, uint64_t deadline_ns) {
  while (true) {
    uint64_t now = assist_monotonic_ns();
    if (now >= deadline_ns) return false;
    uint64_t rem_ms = (deadline_ns - now) / 1000000ULL;
    int timeout = rem_ms > 2147483647ULL ? 2147483647 : (int)(rem_ms == 0 ? 1 : rem_ms);
    struct pollfd pfd = { .fd = fd, .events = events, .revents = 0 };
    int rc = poll(&pfd, 1, timeout);
    if (rc < 0) {
      if (errno == EINTR) continue;
      return false;
    }
    if (rc == 0) return false;
    if (pfd.revents & (POLLERR | POLLNVAL)) return false;
    if (pfd.revents & (events | POLLHUP)) return true;
  }
}

static bool read_exact_deadline(int fd, uint8_t *buf, size_t len, uint64_t deadline_ns) {
  (void)set_nonblock(fd, true);
  size_t got = 0;
  while (got < len) {
    if (assist_monotonic_ns() >= deadline_ns) return false;
    if (!poll_fd_until(fd, POLLIN, deadline_ns)) return false;
    ssize_t n = read(fd, buf + got, len - got);
    if (n < 0) {
      if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) continue;
      return false;
    }
    if (n == 0) return false;
    got += (size_t)n;
  }
  return assist_monotonic_ns() <= deadline_ns;
}

static bool write_exact_deadline(int fd, const uint8_t *buf, size_t len, uint64_t deadline_ns) {
  (void)set_nonblock(fd, true);
  size_t sent = 0;
  while (sent < len) {
    if (assist_monotonic_ns() >= deadline_ns) return false;
    if (!poll_fd_until(fd, POLLOUT, deadline_ns)) return false;
    ssize_t n = write(fd, buf + sent, len - sent);
    if (n < 0) {
      if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) continue;
      return false;
    }
    if (n == 0) return false;
    sent += (size_t)n;
  }
  return assist_monotonic_ns() <= deadline_ns;
}

static bool is_valid_frame_type(uint16_t frame_type) {
  return frame_type == ASSIST_FRAME_TYPE_JSON
    || frame_type == ASSIST_FRAME_TYPE_HEARTBEAT
    || frame_type == ASSIST_FRAME_TYPE_SHUTDOWN;
}

static uint32_t read_u32_be(const uint8_t *p) {
  return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

static uint64_t read_u64_be(const uint8_t *p) {
  return ((uint64_t)read_u32_be(p) << 32) | (uint64_t)read_u32_be(p + 4);
}

static void write_u32_be(uint8_t *p, uint32_t v) {
  p[0] = (uint8_t)((v >> 24) & 0xff);
  p[1] = (uint8_t)((v >> 16) & 0xff);
  p[2] = (uint8_t)((v >> 8) & 0xff);
  p[3] = (uint8_t)(v & 0xff);
}

static void write_u64_be(uint8_t *p, uint64_t v) {
  write_u32_be(p, (uint32_t)(v >> 32));
  write_u32_be(p + 4, (uint32_t)(v & 0xffffffffULL));
}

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
) {
  if (helper_sock < 0 || expected_pid <= 0 || timeout_ms <= 0 || expected_path == NULL) {
    write_err(err_buf, err_len, "invalid handshake arguments");
    return false;
  }

  uint64_t deadline_ns = assist_monotonic_ns() + (uint64_t)timeout_ms * 1000000ULL;
  uint8_t ready[ASSIST_READY_FRAME_SIZE];
  memset(ready, 0, sizeof(ready));

  /* 1. Read complete fixed-size READY frame BEFORE querying peer identity. */
  if (!read_exact_deadline(helper_sock, ready, sizeof(ready), deadline_ns)) {
    write_err(err_buf, err_len, "timed out or received short/closed READY frame");
    return false;
  }
  if (memcmp(ready, READY_MAGIC, 4) != 0) {
    write_err(err_buf, err_len, "invalid READY frame magic");
    return false;
  }
  uint32_t proto_ver = read_u32_be(ready + 4);
  uint64_t seq = read_u64_be(ready + 8);
  uint32_t flags = read_u32_be(ready + 16);
  if (proto_ver != ASSIST_PROTOCOL_VERSION) {
    snprintf(err_buf, err_len, "incompatible READY protocol version %u", proto_ver);
    return false;
  }
  if (seq != 1) {
    snprintf(err_buf, err_len, "unexpected READY frame sequence %llu", (unsigned long long)seq);
    return false;
  }
  if (flags != 0) {
    write_err(err_buf, err_len, "unexpected non-zero READY flags");
    return false;
  }

  /* 2. Query LOCAL_PEERPID and LOCAL_PEERTOKEN only after reading READY. */
  pid_t peer_pid = -1;
  socklen_t pid_len = sizeof(peer_pid);
  if (getsockopt(helper_sock, SOL_LOCAL, LOCAL_PEERPID, &peer_pid, &pid_len) != 0) {
    write_err(err_buf, err_len, "LOCAL_PEERPID query failed");
    return false;
  }
  audit_token_t peer_token;
  socklen_t token_len = sizeof(peer_token);
  if (getsockopt(helper_sock, SOL_LOCAL, LOCAL_PEERTOKEN, &peer_token, &token_len) != 0 || token_len != sizeof(peer_token)) {
    write_err(err_buf, err_len, "LOCAL_PEERTOKEN query failed");
    return false;
  }

  if (peer_pid <= 0 || peer_pid == getpid()) {
    write_err(err_buf, err_len, "peer PID is invalid or self-matched");
    return false;
  }
  if ((int32_t)peer_pid != expected_pid) {
    snprintf(err_buf, err_len, "peer PID %d does not match spawned worker %d", (int)peer_pid, (int)expected_pid);
    return false;
  }

  /* 3. Verify kernel start time, process group, executable path, and SecCode signature. */
  AssistProcessInfo proc_info;
  if (!assist_get_process_info((int32_t)peer_pid, &proc_info)) {
    write_err(err_buf, err_len, "failed to inspect spawned worker process info");
    return false;
  }
  if (proc_info.start_sec != expected_start_sec || proc_info.start_usec != expected_start_usec) {
    write_err(err_buf, err_len, "spawned worker kernel start time mismatch (possible PID reuse)");
    return false;
  }
  if (expected_pgid > 0 && proc_info.pgid != expected_pgid) {
    snprintf(err_buf, err_len, "worker PGID %d outside expected helper PGID %d", proc_info.pgid, expected_pgid);
    return false;
  }
  if (strcmp(proc_info.path, expected_path) != 0) {
    write_err(err_buf, err_len, "worker executable path does not match bundled Node");
    return false;
  }

  AssistCodeSignInfo cs_info;
  if (!verify_codesign_audit_token(&peer_token, mode, expected_team_id, &cs_info)) {
    snprintf(err_buf, err_len, "worker SecCode verification failed: %s", cs_info.error);
    return false;
  }

  if (out_protocol_version) *out_protocol_version = proto_ver;
  if (out_seq) *out_seq = seq;
  return true;
}

bool assist_write_secret_and_close(
  int secret_write_fd,
  uint8_t *secret_buf,
  size_t secret_len,
  char *err_buf,
  size_t err_len
) {
  if (secret_write_fd < 0 || secret_buf == NULL || secret_len == 0) {
    write_err(err_buf, err_len, "invalid secret pipe parameters");
    if (secret_write_fd >= 0) close(secret_write_fd);
    assist_zero_memory(secret_buf, secret_len);
    return false;
  }
  uint64_t deadline_ns = assist_monotonic_ns() + 1000ULL * 1000000ULL;
  bool ok = write_exact_deadline(secret_write_fd, secret_buf, secret_len, deadline_ns);
  close(secret_write_fd);
  assist_zero_memory(secret_buf, secret_len);
  if (!ok) {
    write_err(err_buf, err_len, "failed to deliver one-time secret on pipe");
  }
  return ok;
}

bool assist_send_frame(
  int sock_fd,
  uint64_t seq,
  uint16_t frame_type,
  const uint8_t *payload,
  uint32_t payload_len,
  int32_t timeout_ms
) {
  if (sock_fd < 0 || timeout_ms <= 0 || !is_valid_frame_type(frame_type)) return false;
  if (payload_len > 16 * 1024 * 1024) return false;
  uint8_t hdr[18];
  memcpy(hdr, FRAME_MAGIC, 4);
  write_u64_be(hdr + 4, seq);
  hdr[12] = (uint8_t)((frame_type >> 8) & 0xff);
  hdr[13] = (uint8_t)(frame_type & 0xff);
  write_u32_be(hdr + 14, payload_len);

  uint64_t deadline_ns = assist_monotonic_ns() + (uint64_t)timeout_ms * 1000000ULL;
  if (!write_exact_deadline(sock_fd, hdr, sizeof(hdr), deadline_ns)) return false;
  if (payload_len > 0 && payload != NULL) {
    if (!write_exact_deadline(sock_fd, payload, payload_len, deadline_ns)) return false;
  }
  return true;
}

bool assist_recv_frame(
  int sock_fd,
  uint64_t expected_seq,
  uint16_t *out_frame_type,
  uint8_t **out_payload,
  uint32_t *out_payload_len,
  int32_t timeout_ms
) {
  if (sock_fd < 0 || timeout_ms <= 0 || out_frame_type == NULL || out_payload == NULL || out_payload_len == NULL) {
    return false;
  }
  uint64_t deadline_ns = assist_monotonic_ns() + (uint64_t)timeout_ms * 1000000ULL;
  uint8_t hdr[18];
  if (!read_exact_deadline(sock_fd, hdr, sizeof(hdr), deadline_ns)) return false;
  if (memcmp(hdr, FRAME_MAGIC, 4) != 0) return false;
  uint64_t seq = read_u64_be(hdr + 4);
  if (expected_seq > 0 && seq != expected_seq) return false;
  uint16_t frame_type = (uint16_t)(((uint16_t)hdr[12] << 8) | (uint16_t)hdr[13]);
  if (!is_valid_frame_type(frame_type)) return false;
  uint32_t payload_len = read_u32_be(hdr + 14);
  if (payload_len > 16 * 1024 * 1024) return false;

  uint8_t *buf = (uint8_t *)malloc(payload_len + 1);
  if (buf == NULL) return false;
  if (payload_len > 0) {
    if (!read_exact_deadline(sock_fd, buf, payload_len, deadline_ns)) {
      free(buf);
      return false;
    }
  }
  buf[payload_len] = '\0';
  *out_frame_type = frame_type;
  *out_payload = buf;
  *out_payload_len = payload_len;
  return true;
}

static bool read_exact_deadline_wakeable(
  int fd,
  int wake_fd,
  uint8_t *buf,
  size_t len,
  uint64_t deadline_ns,
  bool *out_woken
) {
  if (out_woken) *out_woken = false;
  size_t off = 0;
  while (off < len) {
    uint64_t now = assist_monotonic_ns();
    if (now >= deadline_ns) return false;
    int timeout_ms = (int)((deadline_ns - now) / 1000000ULL);
    if (timeout_ms <= 0) timeout_ms = 1;

    struct pollfd pfds[2];
    nfds_t count = 1;
    pfds[0].fd = fd;
    pfds[0].events = POLLIN;
    pfds[0].revents = 0;
    if (wake_fd >= 0) {
      pfds[1].fd = wake_fd;
      pfds[1].events = POLLIN;
      pfds[1].revents = 0;
      count = 2;
    }
    int rc = poll(pfds, count, timeout_ms);
    if (rc <= 0) {
      if (rc < 0 && errno == EINTR) continue;
      return false;
    }
    if (count == 2 && (pfds[1].revents & (POLLIN | POLLHUP | POLLERR))) {
      uint8_t drain[64];
      while (read(wake_fd, drain, sizeof(drain)) > 0) {}
      if (out_woken) *out_woken = true;
      return false;
    }
    if (pfds[0].revents & (POLLHUP | POLLERR | POLLNVAL)) {
      if (!(pfds[0].revents & POLLIN)) return false;
    }
    ssize_t n = read(fd, buf + off, len - off);
    if (n <= 0) {
      if (n < 0 && errno == EINTR) continue;
      return false;
    }
    off += (size_t)n;
  }
  return true;
}

void assist_frame_read_state_reset(AssistFrameReadState *state) {
  if (state == NULL) return;
  if (state->payload != NULL) {
    free(state->payload);
    state->payload = NULL;
  }
  state->hdr_read = 0;
  state->frame_type = 0;
  state->payload_len = 0;
  state->payload_read = 0;
}

static AssistFrameRecvStatus read_partial_deadline_wakeable_status(
  int fd,
  int wake_fd,
  uint8_t *buf,
  size_t target_len,
  size_t *io_off,
  uint64_t deadline_ns
) {
  while (*io_off < target_len) {
    uint64_t now = assist_monotonic_ns();
    if (now >= deadline_ns) return ASSIST_FRAME_RECV_TIMEOUT;
    int timeout_ms = (int)((deadline_ns - now) / 1000000ULL);
    if (timeout_ms <= 0) timeout_ms = 1;

    struct pollfd pfds[2];
    nfds_t count = 1;
    pfds[0].fd = fd;
    pfds[0].events = POLLIN;
    pfds[0].revents = 0;
    if (wake_fd >= 0) {
      pfds[1].fd = wake_fd;
      pfds[1].events = POLLIN;
      pfds[1].revents = 0;
      count = 2;
    }
    int rc = poll(pfds, count, timeout_ms);
    if (rc == 0) {
      return ASSIST_FRAME_RECV_TIMEOUT;
    }
    if (rc < 0) {
      if (errno == EINTR) continue;
      return ASSIST_FRAME_RECV_CLOSED_OR_INVALID;
    }
    if (count == 2 && (pfds[1].revents & (POLLIN | POLLHUP | POLLERR))) {
      uint8_t drain[64];
      while (read(wake_fd, drain, sizeof(drain)) > 0) {}
      return ASSIST_FRAME_RECV_WOKEN;
    }
    if (pfds[0].revents & (POLLHUP | POLLERR | POLLNVAL)) {
      if (!(pfds[0].revents & POLLIN)) return ASSIST_FRAME_RECV_CLOSED_OR_INVALID;
    }
    ssize_t n = read(fd, buf + *io_off, target_len - *io_off);
    if (n <= 0) {
      if (n < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) continue;
      return ASSIST_FRAME_RECV_CLOSED_OR_INVALID;
    }
    *io_off += (size_t)n;
  }
  return ASSIST_FRAME_RECV_OK;
}

AssistFrameRecvStatus assist_recv_frame_wakeable_buffered_status(
  int sock_fd,
  int wake_fd,
  uint64_t expected_seq,
  AssistFrameReadState *state,
  uint16_t *out_frame_type,
  uint8_t **out_payload,
  uint32_t *out_payload_len,
  int32_t timeout_ms
) {
  if (sock_fd < 0 || timeout_ms <= 0 || state == NULL || out_frame_type == NULL || out_payload == NULL || out_payload_len == NULL) {
    return ASSIST_FRAME_RECV_CLOSED_OR_INVALID;
  }
  uint64_t deadline_ns = assist_monotonic_ns() + (uint64_t)timeout_ms * 1000000ULL;

  if (state->hdr_read < sizeof(state->hdr)) {
    AssistFrameRecvStatus st = read_partial_deadline_wakeable_status(
      sock_fd, wake_fd, state->hdr, sizeof(state->hdr), &state->hdr_read, deadline_ns
    );
    if (st != ASSIST_FRAME_RECV_OK) {
      if (st == ASSIST_FRAME_RECV_CLOSED_OR_INVALID) {
        assist_frame_read_state_reset(state);
      }
      return st;
    }
    if (memcmp(state->hdr, FRAME_MAGIC, 4) != 0) {
      assist_frame_read_state_reset(state);
      return ASSIST_FRAME_RECV_CLOSED_OR_INVALID;
    }
    uint64_t seq = read_u64_be(state->hdr + 4);
    if (expected_seq > 0 && seq != expected_seq) {
      assist_frame_read_state_reset(state);
      return ASSIST_FRAME_RECV_CLOSED_OR_INVALID;
    }
    uint16_t ft = (uint16_t)(((uint16_t)state->hdr[12] << 8) | (uint16_t)state->hdr[13]);
    if (!is_valid_frame_type(ft)) {
      assist_frame_read_state_reset(state);
      return ASSIST_FRAME_RECV_CLOSED_OR_INVALID;
    }
    uint32_t plen = read_u32_be(state->hdr + 14);
    if (plen > 16 * 1024 * 1024) {
      assist_frame_read_state_reset(state);
      return ASSIST_FRAME_RECV_CLOSED_OR_INVALID;
    }
    state->frame_type = ft;
    state->payload_len = plen;
    state->payload_read = 0;
    state->payload = (uint8_t *)malloc(plen + 1);
    if (state->payload == NULL) {
      assist_frame_read_state_reset(state);
      return ASSIST_FRAME_RECV_CLOSED_OR_INVALID;
    }
  }

  if (state->payload_len > 0 && state->payload_read < state->payload_len) {
    AssistFrameRecvStatus st = read_partial_deadline_wakeable_status(
      sock_fd, wake_fd, state->payload, state->payload_len, &state->payload_read, deadline_ns
    );
    if (st != ASSIST_FRAME_RECV_OK) {
      if (st == ASSIST_FRAME_RECV_CLOSED_OR_INVALID) {
        assist_frame_read_state_reset(state);
      }
      return st;
    }
  }

  state->payload[state->payload_len] = '\0';
  *out_frame_type = state->frame_type;
  *out_payload = state->payload;
  *out_payload_len = state->payload_len;
  /* Transfer payload buffer ownership to caller and reset state cleanly for next frame! */
  state->payload = NULL;
  state->hdr_read = 0;
  state->frame_type = 0;
  state->payload_len = 0;
  state->payload_read = 0;
  return ASSIST_FRAME_RECV_OK;
}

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
) {
  AssistFrameRecvStatus st = assist_recv_frame_wakeable_buffered_status(
    sock_fd, wake_fd, expected_seq, state, out_frame_type, out_payload, out_payload_len, timeout_ms
  );
  if (out_woken) *out_woken = (st == ASSIST_FRAME_RECV_WOKEN);
  return st == ASSIST_FRAME_RECV_OK;
}

bool assist_recv_frame_wakeable(
  int sock_fd,
  int wake_fd,
  uint64_t expected_seq,
  uint16_t *out_frame_type,
  uint8_t **out_payload,
  uint32_t *out_payload_len,
  int32_t timeout_ms,
  bool *out_woken
) {
  if (out_woken) *out_woken = false;
  if (sock_fd < 0 || timeout_ms <= 0 || out_frame_type == NULL || out_payload == NULL || out_payload_len == NULL) {
    return false;
  }
  uint64_t deadline_ns = assist_monotonic_ns() + (uint64_t)timeout_ms * 1000000ULL;
  uint8_t hdr[18];
  if (!read_exact_deadline_wakeable(sock_fd, wake_fd, hdr, sizeof(hdr), deadline_ns, out_woken)) return false;
  if (memcmp(hdr, FRAME_MAGIC, 4) != 0) return false;
  uint64_t seq = read_u64_be(hdr + 4);
  if (expected_seq > 0 && seq != expected_seq) return false;
  uint16_t frame_type = (uint16_t)(((uint16_t)hdr[12] << 8) | (uint16_t)hdr[13]);
  if (!is_valid_frame_type(frame_type)) return false;
  uint32_t payload_len = read_u32_be(hdr + 14);
  if (payload_len > 16 * 1024 * 1024) return false;

  uint8_t *buf = (uint8_t *)malloc(payload_len + 1);
  if (buf == NULL) return false;
  if (payload_len > 0) {
    if (!read_exact_deadline_wakeable(sock_fd, wake_fd, buf, payload_len, deadline_ns, out_woken)) {
      free(buf);
      return false;
    }
  }
  buf[payload_len] = '\0';
  *out_frame_type = frame_type;
  *out_payload = buf;
  *out_payload_len = payload_len;
  return true;
}

int assist_poll_socket_or_wake(int sock_fd, int wake_fd, int32_t timeout_ms) {
  if (sock_fd < 0 || timeout_ms < 0) return -1;
  struct pollfd pfds[2];
  nfds_t count = 1;
  pfds[0].fd = sock_fd;
  pfds[0].events = POLLIN;
  pfds[0].revents = 0;
  if (wake_fd >= 0) {
    pfds[1].fd = wake_fd;
    pfds[1].events = POLLIN;
    pfds[1].revents = 0;
    count = 2;
  }
  int rc = poll(pfds, count, timeout_ms);
  if (rc == 0) return 0;
  if (rc < 0) {
    if (errno == EINTR) return 2;
    return -1;
  }
  if (count == 2 && (pfds[1].revents & (POLLIN | POLLHUP | POLLERR))) {
    uint8_t drain[64];
    while (read(wake_fd, drain, sizeof(drain)) > 0) {}
    return 2;
  }
  if (pfds[0].revents & POLLIN) {
    return 1;
  }
  if (pfds[0].revents & (POLLHUP | POLLERR | POLLNVAL)) {
    return -1;
  }
  return 0;
}

int32_t assist_peek_socket_queued_bytes(int sock_fd) {
  if (sock_fd < 0) return -1;
  struct pollfd pfd;
  pfd.fd = sock_fd;
  pfd.events = POLLIN;
  pfd.revents = 0;
  int rc = poll(&pfd, 1, 0);
  if (rc < 0) return -1;
  if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) return -1;
  int avail = 0;
  if (ioctl(sock_fd, FIONREAD, &avail) != 0 || avail < 0) return -1;
  return (int32_t)avail;
}

bool assist_clear_cloexec(int fd) {
  if (fd < 0) return false;
  int flags = fcntl(fd, F_GETFD);
  if (flags < 0) return false;
  if ((flags & FD_CLOEXEC) != 0) {
    if (fcntl(fd, F_SETFD, flags & ~FD_CLOEXEC) != 0) return false;
  }
  return true;
}

void assist_free_buffer(void *ptr) {
  free(ptr);
}
