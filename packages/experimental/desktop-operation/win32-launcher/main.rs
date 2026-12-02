//! Dedicated native Windows Job-containment launcher for `desktop-operation`.
//!
//! Enforces three invariants on Windows (`win32-x64`) without adding crate dependencies:
//! 1. Acquires a non-blocking exclusive `LockFileEx` byte-range lock on `agent-desktop.lock`
//!    before touching Job or child handles (exits `2` when contended).
//! 2. Creates an unnamed Job object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
//!    (breakaway disallowed), spawns the target binary with `CREATE_SUSPENDED | CREATE_NO_WINDOW`,
//!    calls `AssignProcessToJobObject`, and terminates+reaps the suspended child before `ResumeThread`
//!    if assignment fails.
//! 3. Monitors child exit, parent `supervisor` liveness (`SYNCHRONIZE`), and the graceful `--stop-pipe`
//!    handle via `WaitForMultipleObjects`, terminating the Job and waiting until `ActiveProcesses == 0`
//!    before releasing `LockFileEx`.

#![deny(warnings)]

use std::env;
use std::ffi::{OsStr, OsString};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::mem::{size_of, zeroed};
use std::process::ExitCode;
use std::ptr::null;
use std::thread;
use std::time::{Duration, Instant};

type Handle = isize;
type Bool = i32;
type Dword = u32;

const INVALID_HANDLE_VALUE: Handle = -1;
const FALSE: Bool = 0;
const TRUE: Bool = 1;

const GENERIC_READ: Dword = 0x8000_0000;
const GENERIC_WRITE: Dword = 0x4000_0000;
const FILE_SHARE_READ: Dword = 0x0000_0001;
const FILE_SHARE_WRITE: Dword = 0x0000_0002;
const OPEN_ALWAYS: Dword = 4;
const FILE_ATTRIBUTE_NORMAL: Dword = 0x0000_0080;

const LOCKFILE_FAIL_IMMEDIATELY: Dword = 0x0000_0001;
const LOCKFILE_EXCLUSIVE_LOCK: Dword = 0x0000_0002;

const SYNCHRONIZE: Dword = 0x0010_0000;

const HANDLE_FLAG_INHERIT: Dword = 0x0000_0001;
const STD_INPUT_HANDLE: Dword = (-10i32) as Dword;
const STD_OUTPUT_HANDLE: Dword = (-11i32) as Dword;
const STD_ERROR_HANDLE: Dword = (-12i32) as Dword;
const STARTF_USESTDHANDLES: Dword = 0x0000_0100;

const CREATE_SUSPENDED: Dword = 0x0000_0004;
const CREATE_NO_WINDOW: Dword = 0x0800_0000;

const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION_CLASS: i32 = 1;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: Dword = 0x0000_2000;

const WAIT_OBJECT_0: Dword = 0x0000_0000;
const WAIT_TIMEOUT: Dword = 0x0000_0102;
const INFINITE: Dword = 0xFFFF_FFFF;

const SHARED_DESKTOP_LEASE_HELD: &str = "desktop-operation: shared desktop lease is held\n";

#[repr(C)]
struct Overlapped {
    internal: usize,
    internal_high: usize,
    offset: Dword,
    offset_high: Dword,
    event: Handle,
}

#[repr(C)]
struct StartupInfoW {
    cb: Dword,
    reserved: *mut u16,
    desktop: *mut u16,
    title: *mut u16,
    x: Dword,
    y: Dword,
    x_size: Dword,
    y_size: Dword,
    x_count_chars: Dword,
    y_count_chars: Dword,
    fill_attribute: Dword,
    flags: Dword,
    show_window: u16,
    cb_reserved2: u16,
    lp_reserved2: *mut u8,
    std_input: Handle,
    std_output: Handle,
    std_error: Handle,
}

#[repr(C)]
struct ProcessInformation {
    process: Handle,
    thread: Handle,
    process_id: Dword,
    thread_id: Dword,
}

#[repr(C)]
struct JobObjectBasicLimitInformation {
    per_process_user_time_limit: i64,
    per_job_user_time_limit: i64,
    limit_flags: Dword,
    minimum_working_set_size: usize,
    maximum_working_set_size: usize,
    active_process_limit: Dword,
    affinity: usize,
    priority_class: Dword,
    scheduling_class: Dword,
}

#[repr(C)]
struct IoCounters {
    read_operation_count: u64,
    write_operation_count: u64,
    other_operation_count: u64,
    read_transfer_count: u64,
    write_transfer_count: u64,
    other_transfer_count: u64,
}

#[repr(C)]
struct JobObjectExtendedLimitInformation {
    basic_limit_information: JobObjectBasicLimitInformation,
    io_info: IoCounters,
    process_memory_limit: usize,
    job_memory_limit: usize,
    peak_process_memory_used: usize,
    peak_job_memory_used: usize,
}

#[repr(C)]
struct JobObjectBasicAccountingInformation {
    total_user_time: i64,
    total_kernel_time: i64,
    this_period_total_user_time: i64,
    this_period_total_kernel_time: i64,
    total_page_fault_count: Dword,
    total_processes: Dword,
    active_processes: Dword,
    total_terminated_processes: Dword,
}

#[cfg_attr(target_os = "windows", link(name = "kernel32"))]
extern "system" {
    fn CreateFileW(
        file_name: *const u16,
        desired_access: Dword,
        share_mode: Dword,
        security_attributes: *const u8,
        creation_disposition: Dword,
        flags_and_attributes: Dword,
        template_file: Handle,
    ) -> Handle;
    fn LockFileEx(
        file: Handle,
        flags: Dword,
        reserved: Dword,
        bytes_low: Dword,
        bytes_high: Dword,
        overlapped: *mut Overlapped,
    ) -> Bool;
    fn UnlockFileEx(
        file: Handle,
        reserved: Dword,
        bytes_low: Dword,
        bytes_high: Dword,
        overlapped: *mut Overlapped,
    ) -> Bool;
    fn OpenProcess(desired_access: Dword, inherit_handle: Bool, process_id: Dword) -> Handle;
    fn CreateJobObjectW(security_attributes: *const u8, name: *const u16) -> Handle;
    fn SetInformationJobObject(
        job: Handle,
        info_class: i32,
        info: *const u8,
        info_length: Dword,
    ) -> Bool;
    fn QueryInformationJobObject(
        job: Handle,
        info_class: i32,
        info: *mut u8,
        info_length: Dword,
        return_length: *mut Dword,
    ) -> Bool;
    fn AssignProcessToJobObject(job: Handle, process: Handle) -> Bool;
    fn TerminateJobObject(job: Handle, exit_code: Dword) -> Bool;
    fn GetStdHandle(std_handle: Dword) -> Handle;
    fn SetHandleInformation(object: Handle, mask: Dword, flags: Dword) -> Bool;
    fn CreateProcessW(
        application_name: *const u16,
        command_line: *mut u16,
        process_attributes: *const u8,
        thread_attributes: *const u8,
        inherit_handles: Bool,
        creation_flags: Dword,
        environment: *const u8,
        current_directory: *const u16,
        startup_info: *const StartupInfoW,
        process_information: *mut ProcessInformation,
    ) -> Bool;
    fn ResumeThread(thread: Handle) -> Dword;
    fn TerminateProcess(process: Handle, exit_code: Dword) -> Bool;
    fn GetExitCodeProcess(process: Handle, exit_code: *mut Dword) -> Bool;
    fn CreateEventW(
        event_attributes: *const u8,
        manual_reset: Bool,
        initial_state: Bool,
        name: *const u16,
    ) -> Handle;
    fn SetEvent(event: Handle) -> Bool;
    fn WaitForSingleObject(handle: Handle, milliseconds: Dword) -> Dword;
    fn WaitForMultipleObjects(
        count: Dword,
        handles: *const Handle,
        wait_all: Bool,
        milliseconds: Dword,
    ) -> Dword;
    fn CloseHandle(object: Handle) -> Bool;
    fn GetLastError() -> Dword;
}

struct ParsedArgs {
    parent_pid: Dword,
    lock_file: OsString,
    stop_pipe: OsString,
    pid_file: Option<OsString>,
    binary: OsString,
    child_args: Vec<OsString>,
}

#[cfg(windows)]
fn os_str_to_wide_units(value: &OsStr) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    value.encode_wide().collect()
}

#[cfg(not(windows))]
fn os_str_to_wide_units(value: &OsStr) -> Vec<u16> {
    value.to_string_lossy().encode_utf16().collect()
}

fn os_str_to_wide_z(value: &OsStr) -> Vec<u16> {
    let mut units = os_str_to_wide_units(value);
    units.push(0);
    units
}

fn append_quoted_wide_arg(out: &mut Vec<u16>, arg: &OsStr) {
    let units = os_str_to_wide_units(arg);
    let needs_quotes = units.is_empty()
        || units
            .iter()
            .any(|&ch| ch == b' ' as u16 || ch == b'\t' as u16 || ch == b'"' as u16);
    if !needs_quotes {
        out.extend_from_slice(&units);
        return;
    }
    out.push(b'"' as u16);
    let mut backslashes: usize = 0;
    for ch in units {
        if ch == b'\\' as u16 {
            backslashes += 1;
        } else if ch == b'"' as u16 {
            for _ in 0..(backslashes * 2 + 1) {
                out.push(b'\\' as u16);
            }
            out.push(b'"' as u16);
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push(b'\\' as u16);
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push(b'\\' as u16);
    }
    out.push(b'"' as u16);
}

fn encode_windows_command_line(binary: &OsStr, args: &[OsString]) -> Vec<u16> {
    let mut cmd = Vec::new();
    append_quoted_wide_arg(&mut cmd, binary);
    for arg in args {
        cmd.push(b' ' as u16);
        append_quoted_wide_arg(&mut cmd, arg);
    }
    cmd.push(0);
    cmd
}

fn parse_args(raw: Vec<OsString>) -> Result<ParsedArgs, String> {
    let mut parent_pid: Option<Dword> = None;
    let mut lock_file: Option<OsString> = None;
    let mut stop_pipe: Option<OsString> = None;
    let mut pid_file: Option<OsString> = None;
    let mut index = 0;
    while index < raw.len() {
        let current = raw[index].to_string_lossy();
        if current == "--" {
            let rest = &raw[(index + 1)..];
            let Some((binary, child_args)) = rest.split_first() else {
                return Err(String::from("missing child binary after --"));
            };
            let Some(pid) = parent_pid else {
                return Err(String::from("missing --parent-pid"));
            };
            let Some(lock) = lock_file else {
                return Err(String::from("missing --lock-file"));
            };
            let Some(stop) = stop_pipe else {
                return Err(String::from("missing --stop-pipe"));
            };
            if binary.is_empty() {
                return Err(String::from("empty child binary"));
            }
            return Ok(ParsedArgs {
                parent_pid: pid,
                lock_file: lock,
                stop_pipe: stop,
                pid_file,
                binary: binary.clone(),
                child_args: child_args.to_vec(),
            });
        }
        let Some(value) = raw.get(index + 1) else {
            return Err(format!("missing value for {current}"));
        };
        match current.as_ref() {
            "--parent-pid" => {
                let parsed = value
                    .to_string_lossy()
                    .parse::<Dword>()
                    .map_err(|_| String::from("invalid --parent-pid"))?;
                if parsed == 0 {
                    return Err(String::from("--parent-pid must be positive"));
                }
                parent_pid = Some(parsed);
            }
            "--lock-file" => {
                lock_file = Some(value.clone());
            }
            "--stop-pipe" => {
                stop_pipe = Some(value.clone());
            }
            "--pid-file" => {
                pid_file = Some(value.clone());
            }
            other => {
                return Err(format!("unknown flag: {other}"));
            }
        }
        index += 2;
    }
    Err(String::from("missing -- separator"))
}

fn env_flag_enabled(name: &str) -> bool {
    env::var_os(name).as_deref() == Some(OsStr::new("1"))
}

fn is_valid_handle(handle: Handle) -> bool {
    handle != 0 && handle != INVALID_HANDLE_VALUE
}

fn wait_for_job_drain(job: Handle, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        let mut accounting: JobObjectBasicAccountingInformation = unsafe { zeroed() };
        let mut returned: Dword = 0;
        let ok = unsafe {
            QueryInformationJobObject(
                job,
                JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION_CLASS,
                (&mut accounting as *mut JobObjectBasicAccountingInformation).cast::<u8>(),
                size_of::<JobObjectBasicAccountingInformation>() as Dword,
                &mut returned,
            )
        };
        if ok != FALSE && accounting.active_processes == 0 {
            return;
        }
        thread::sleep(Duration::from_millis(5));
    }
}

fn unlock_and_close_lock(lock_handle: Handle) {
    let mut overlapped: Overlapped = unsafe { zeroed() };
    unsafe {
        let _ = UnlockFileEx(lock_handle, 0, 1, 0, &mut overlapped);
        let _ = CloseHandle(lock_handle);
    }
}

/// Execute the native Win32 containment lifecycle and return the process exit code.
pub fn run_launcher(raw_args: Vec<OsString>) -> u8 {
    let parsed = match parse_args(raw_args) {
        Ok(args) => args,
        Err(message) => {
            let _ = writeln!(std::io::stderr(), "desktop-operation-win32-launcher: {message}");
            return 1;
        }
    };

    let wide_lock = os_str_to_wide_z(&parsed.lock_file);
    let lock_handle = unsafe {
        CreateFileW(
            wide_lock.as_ptr(),
            GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            null(),
            OPEN_ALWAYS,
            FILE_ATTRIBUTE_NORMAL,
            0,
        )
    };
    if !is_valid_handle(lock_handle) {
        let err = unsafe { GetLastError() };
        let _ = writeln!(
            std::io::stderr(),
            "desktop-operation-win32-launcher: failed to open lock file (win32={err})"
        );
        return 1;
    }

    let mut lock_overlapped: Overlapped = unsafe { zeroed() };
    let locked = unsafe {
        LockFileEx(
            lock_handle,
            LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
            0,
            1,
            0,
            &mut lock_overlapped,
        )
    };
    if locked == FALSE {
        unsafe {
            let _ = CloseHandle(lock_handle);
        }
        let _ = std::io::stderr().write_all(SHARED_DESKTOP_LEASE_HELD.as_bytes());
        return 2;
    }

    let parent_handle = unsafe { OpenProcess(SYNCHRONIZE, FALSE, parsed.parent_pid) };
    if !is_valid_handle(parent_handle) {
        unlock_and_close_lock(lock_handle);
        let _ = writeln!(
            std::io::stderr(),
            "desktop-operation-win32-launcher: parent pid {} is unavailable",
            parsed.parent_pid
        );
        return 1;
    }
    if unsafe { WaitForSingleObject(parent_handle, 0) } != WAIT_TIMEOUT {
        unsafe {
            let _ = CloseHandle(parent_handle);
        }
        unlock_and_close_lock(lock_handle);
        return 1;
    }

    if env_flag_enabled("DSH_WIN32_LAUNCHER_FAIL_JOB") {
        unsafe {
            let _ = CloseHandle(parent_handle);
        }
        unlock_and_close_lock(lock_handle);
        let _ = writeln!(
            std::io::stderr(),
            "desktop-operation-win32-launcher: simulated Job setup failure"
        );
        return 1;
    }

    let job_handle = unsafe { CreateJobObjectW(null(), null()) };
    if !is_valid_handle(job_handle) {
        let err = unsafe { GetLastError() };
        unsafe {
            let _ = CloseHandle(parent_handle);
        }
        unlock_and_close_lock(lock_handle);
        let _ = writeln!(
            std::io::stderr(),
            "desktop-operation-win32-launcher: CreateJobObjectW failed (win32={err})"
        );
        return 1;
    }

    let mut limits: JobObjectExtendedLimitInformation = unsafe { zeroed() };
    limits.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let limits_ok = unsafe {
        SetInformationJobObject(
            job_handle,
            JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
            (&limits as *const JobObjectExtendedLimitInformation).cast::<u8>(),
            size_of::<JobObjectExtendedLimitInformation>() as Dword,
        )
    };
    if limits_ok == FALSE {
        let err = unsafe { GetLastError() };
        unsafe {
            let _ = CloseHandle(job_handle);
            let _ = CloseHandle(parent_handle);
        }
        unlock_and_close_lock(lock_handle);
        let _ = writeln!(
            std::io::stderr(),
            "desktop-operation-win32-launcher: SetInformationJobObject failed (win32={err})"
        );
        return 1;
    }

    let std_in = unsafe { GetStdHandle(STD_INPUT_HANDLE) };
    let std_out = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };
    let std_err = unsafe { GetStdHandle(STD_ERROR_HANDLE) };
    let mut inherit_handles = FALSE;
    for handle in [std_in, std_out, std_err] {
        if is_valid_handle(handle) {
            unsafe {
                let _ = SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
            }
            inherit_handles = TRUE;
        }
    }

    let mut startup: StartupInfoW = unsafe { zeroed() };
    startup.cb = size_of::<StartupInfoW>() as Dword;
    if inherit_handles == TRUE {
        startup.flags = STARTF_USESTDHANDLES;
        startup.std_input = std_in;
        startup.std_output = std_out;
        startup.std_error = std_err;
    }

    let wide_binary = os_str_to_wide_z(&parsed.binary);
    let mut wide_cmdline = encode_windows_command_line(&parsed.binary, &parsed.child_args);
    let mut proc_info: ProcessInformation = unsafe { zeroed() };

    let spawned = unsafe {
        CreateProcessW(
            wide_binary.as_ptr(),
            wide_cmdline.as_mut_ptr(),
            null(),
            null(),
            inherit_handles,
            CREATE_SUSPENDED | CREATE_NO_WINDOW,
            null(),
            null(),
            &startup,
            &mut proc_info,
        )
    };
    if spawned == FALSE {
        let err = unsafe { GetLastError() };
        unsafe {
            let _ = CloseHandle(job_handle);
            let _ = CloseHandle(parent_handle);
        }
        unlock_and_close_lock(lock_handle);
        let _ = writeln!(
            std::io::stderr(),
            "desktop-operation-win32-launcher: CreateProcessW failed (win32={err})"
        );
        return 1;
    }

    let assigned = if env_flag_enabled("DSH_WIN32_LAUNCHER_FAIL_ASSIGN") {
        FALSE
    } else {
        unsafe { AssignProcessToJobObject(job_handle, proc_info.process) }
    };
    if assigned == FALSE {
        let err = unsafe { GetLastError() };
        unsafe {
            let _ = TerminateProcess(proc_info.process, 1);
            let _ = WaitForSingleObject(proc_info.process, INFINITE);
            let _ = CloseHandle(proc_info.thread);
            let _ = CloseHandle(proc_info.process);
            let _ = CloseHandle(job_handle);
            let _ = CloseHandle(parent_handle);
        }
        unlock_and_close_lock(lock_handle);
        let _ = writeln!(
            std::io::stderr(),
            "desktop-operation-win32-launcher: AssignProcessToJobObject failed before ResumeThread (win32={err})"
        );
        return 1;
    }

    if let Some(pid_path) = parsed.pid_file.as_ref() {
        let _ = fs::write(pid_path, format!("{}\n", proc_info.process_id));
    }

    let resumed = unsafe { ResumeThread(proc_info.thread) };
    unsafe {
        let _ = CloseHandle(proc_info.thread);
    }
    if resumed == u32::MAX {
        unsafe {
            let _ = TerminateJobObject(job_handle, 1);
            let _ = WaitForSingleObject(proc_info.process, 5_000);
        }
        wait_for_job_drain(job_handle, Duration::from_secs(5));
        unsafe {
            let _ = CloseHandle(proc_info.process);
            let _ = CloseHandle(job_handle);
            let _ = CloseHandle(parent_handle);
        }
        unlock_and_close_lock(lock_handle);
        return 1;
    }

    let stop_event = unsafe { CreateEventW(null(), TRUE, FALSE, null()) };
    if !is_valid_handle(stop_event) {
        unsafe {
            let _ = TerminateJobObject(job_handle, 1);
            let _ = WaitForSingleObject(proc_info.process, 5_000);
        }
        wait_for_job_drain(job_handle, Duration::from_secs(5));
        unsafe {
            let _ = CloseHandle(proc_info.process);
            let _ = CloseHandle(job_handle);
            let _ = CloseHandle(parent_handle);
        }
        unlock_and_close_lock(lock_handle);
        return 1;
    }

    if !parsed.stop_pipe.is_empty() {
        let stop_pipe_path = parsed.stop_pipe.clone();
        let stop_event_handle = stop_event;
        thread::spawn(move || {
            match OpenOptions::new().read(true).open(&stop_pipe_path) {
                Ok(mut pipe) => {
                    let mut byte = [0u8; 1];
                    let _ = pipe.read(&mut byte);
                }
                Err(_) => {}
            }
            unsafe {
                let _ = SetEvent(stop_event_handle);
            }
        });
    }

    let wait_handles = [proc_info.process, parent_handle, stop_event];
    let signaled = unsafe {
        WaitForMultipleObjects(
            wait_handles.len() as Dword,
            wait_handles.as_ptr(),
            FALSE,
            INFINITE,
        )
    };

    let exit_code: u8 = if signaled == WAIT_OBJECT_0 {
        let mut raw_code: Dword = 1;
        unsafe {
            let _ = GetExitCodeProcess(proc_info.process, &mut raw_code);
            let _ = TerminateJobObject(job_handle, 1);
        }
        if raw_code == 0 {
            0
        } else if raw_code <= u8::MAX as Dword {
            raw_code as u8
        } else {
            1
        }
    } else if signaled == WAIT_OBJECT_0 + 2 {
        unsafe {
            let _ = TerminateJobObject(job_handle, 0);
        }
        0
    } else {
        unsafe {
            let _ = TerminateJobObject(job_handle, 1);
        }
        1
    };

    unsafe {
        let _ = WaitForSingleObject(proc_info.process, 5_000);
    }
    wait_for_job_drain(job_handle, Duration::from_secs(5));

    unsafe {
        let _ = CloseHandle(proc_info.process);
        let _ = CloseHandle(stop_event);
        let _ = CloseHandle(job_handle);
        let _ = CloseHandle(parent_handle);
    }
    unlock_and_close_lock(lock_handle);

    exit_code
}

#[allow(dead_code)]
fn main() -> ExitCode {
    let args: Vec<OsString> = env::args_os().skip(1).collect();
    ExitCode::from(run_launcher(args))
}
