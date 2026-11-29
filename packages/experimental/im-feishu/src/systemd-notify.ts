/**
 * Bounded systemd sd_notify readiness, watchdog, and stopping helper for the
 * opt-in M1 single-daemon gateway profile.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/systemd-notify
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { z } from 'zod'

const execFileAsync = promisify(execFile)

/** Standard BSD sysexits(3) exit code for permanent configuration errors (`RestartPreventExitStatus=78`). */
export const EX_CONFIG = 78

/** Validated configuration for systemd readiness and watchdog notifications. */
export const systemdNotifyConfigSchema = z.object({
  /** Enable sd_notify integration when `NOTIFY_SOCKET` is present in the environment. */
  enabled: z.boolean().default(true),
  /** Absolute path to `systemd-notify` invoked with a scrubbed environment containing `NOTIFY_SOCKET`. */
  notifyBinaryPath: z.string().min(1).default('/usr/bin/systemd-notify'),
  /** Maximum time to wait for one notification invocation to settle. */
  notifyTimeoutMs: z.number().int().positive().max(30_000).default(2_000),
  /** Lower bound for the derived watchdog ping interval in milliseconds. */
  minWatchdogIntervalMs: z.number().int().positive().max(60_000).default(1_000),
}).strict()

/** Raw systemd notification settings before default resolution. */
export type SystemdNotifyRawConfig = z.input<typeof systemdNotifyConfigSchema>
/** Resolved systemd notification settings. */
export type SystemdNotifyConfig = z.output<typeof systemdNotifyConfigSchema>

/** Low-level notification transport replaceable by unit tests. */
export type SystemdNotifyTransport = (args: readonly string[]) => Promise<void>

/** Environment values consumed by `SystemdNotifier`. */
export interface SystemdNotifyEnvironment {
  readonly NOTIFY_SOCKET?: string | undefined
  readonly WATCHDOG_USEC?: string | undefined
  readonly WATCHDOG_PID?: string | undefined
}

/**
 * Derive the watchdog heartbeat interval in milliseconds per `sd_watchdog_enabled(3)`.
 *
 * @param env - Process environment snapshot.
 * @param pid - Current process ID.
 * @param minIntervalMs - Configured minimum heartbeat interval in milliseconds.
 * @returns Interval in milliseconds when watchdog is active for this PID, or `null` when disabled.
 */
export function resolveWatchdogIntervalMs(
  env: SystemdNotifyEnvironment,
  pid: number,
  minIntervalMs: number,
): number | null {
  if (!env.NOTIFY_SOCKET) return null
  const rawUsec = env.WATCHDOG_USEC?.trim()
  if (!rawUsec || !/^[1-9][0-9]*$/.test(rawUsec)) return null
  const rawPid = env.WATCHDOG_PID?.trim()
  if (rawPid && (!/^[1-9][0-9]*$/.test(rawPid) || Number(rawPid) !== pid)) return null
  const usec = Number(rawUsec)
  if (!Number.isSafeInteger(usec) || usec <= 0) return null
  // Ping at half the configured WatchdogSec period so jitter never triggers a spurious timeout.
  return Math.max(minIntervalMs, Math.floor(usec / 2000))
}

/**
 * Bounded systemd `sd_notify` controller with serialized delivery and quiescent close.
 */
export class SystemdNotifier {
  private readonly config: SystemdNotifyConfig
  private readonly socket: string | undefined
  private readonly watchdogMs: number | null
  private readonly sendArgs: SystemdNotifyTransport
  private timer: ReturnType<typeof setInterval> | undefined
  private tail: Promise<void> = Promise.resolve()
  private closed = false

  /**
   * Create a systemd notifier bound to the current launch environment.
   *
   * @param rawConfig - Optional validated configuration overrides.
   * @param env - Environment snapshot (`process.env` by default).
   * @param pid - Process ID (`process.pid` by default).
   * @param transport - Optional test transport overriding `/usr/bin/systemd-notify`.
   */
  constructor(
    rawConfig: SystemdNotifyRawConfig = {},
    env: SystemdNotifyEnvironment = process.env,
    pid: number = process.pid,
    transport?: SystemdNotifyTransport,
  ) {
    this.config = systemdNotifyConfigSchema.parse(rawConfig)
    const socket = this.config.enabled ? env.NOTIFY_SOCKET?.trim() : undefined
    this.socket = socket && socket.length > 0 ? socket : undefined
    this.watchdogMs = this.socket ? resolveWatchdogIntervalMs(env, pid, this.config.minWatchdogIntervalMs) : null
    this.sendArgs = transport ?? (async (args) => {
      if (!this.socket) return
      await execFileAsync(this.config.notifyBinaryPath, [...args], {
        env: { PATH: '/usr/bin:/bin', NOTIFY_SOCKET: this.socket },
        timeout: this.config.notifyTimeoutMs,
        maxBuffer: 64 * 1024,
      })
    })
  }

  /** Whether `NOTIFY_SOCKET` is configured and notifications are active. */
  get enabled(): boolean {
    return this.socket !== undefined
  }

  /** Effective watchdog ping interval in milliseconds, or `null` when watchdog is not enabled. */
  get watchdogIntervalMs(): number | null {
    return this.watchdogMs
  }

  /**
   * Send `READY=1` (with an optional sanitized status message) to systemd.
   *
   * @param status - Optional short human-readable status line (must contain no secrets).
   * @returns Resolution after the notification settles.
   */
  notifyReady(status?: string): Promise<void> {
    const args = ['--ready']
    if (status) args.push(`--status=${sanitizeStatus(status)}`)
    return this.enqueue(args)
  }

  /**
   * Send `WATCHDOG=1` to reset systemd's watchdog deadline.
   *
   * @returns Resolution after the notification settles.
   */
  notifyWatchdog(): Promise<void> {
    return this.enqueue(['WATCHDOG=1'])
  }

  /**
   * Send `STOPPING=1` (with an optional sanitized status message) at shutdown entry.
   *
   * @param status - Optional short status line.
   * @returns Resolution after the notification settles.
   */
  notifyStopping(status?: string): Promise<void> {
    const args = ['STOPPING=1']
    if (status) args.push(`STATUS=${sanitizeStatus(status)}`)
    return this.enqueue(args)
  }

  /**
   * Send a sanitized `STATUS=` update to systemd.
   *
   * @param status - Short human-readable status line without credentials or message text.
   * @returns Resolution after the notification settles.
   */
  notifyStatus(status: string): Promise<void> {
    return this.enqueue([`--status=${sanitizeStatus(status)}`])
  }

  /**
   * Start periodic `WATCHDOG=1` pings when `WATCHDOG_USEC` is active.
   *
   * @param onError - Optional callback invoked when a watchdog ping fails.
   */
  startWatchdog(onError?: (error: unknown) => void): void {
    if (this.closed || this.timer !== undefined || this.watchdogMs === null) return
    this.timer = setInterval(() => {
      if (this.closed) return
      void this.notifyWatchdog().catch((error: unknown) => {
        if (!this.closed) onError?.(error)
      })
    }, this.watchdogMs)
    this.timer.unref()
  }

  /**
   * Stop the watchdog timer and await any in-flight notification to quiescence.
   *
   * @returns Resolution once all queued notifications have settled.
   */
  async close(): Promise<void> {
    this.closed = true
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    await this.tail.catch(() => undefined)
  }

  private enqueue(args: readonly string[]): Promise<void> {
    if (!this.socket) return Promise.resolve()
    const next = this.tail.catch(() => undefined).then(() => this.sendArgs(args))
    this.tail = next
    return next
  }
}

function sanitizeStatus(status: string): string {
  return status.replace(/[\r\n\0]+/g, ' ').trim().slice(0, 160)
}
