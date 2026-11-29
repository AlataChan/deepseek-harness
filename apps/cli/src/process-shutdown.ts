/** Bounded, escalating process shutdown for the long-lived CLI surfaces. */

/** Maximum grace allowed for the application tree to dispose before process exit. */
export const PROCESS_SHUTDOWN_TIMEOUT_MS = 5_000

/** Scoped shutdown grace policy registered by supervised daemon plugins. */
export interface ProcessShutdownGraceOptions {
  /** Minimum graceful-disposal window in milliseconds. */
  readonly timeoutMs: number
  /** When true, timeout expiry or disposal failure forces a non-zero exit code instead of 0. */
  readonly failOnIncomplete?: boolean | undefined
}

/** Process-exit controller shared by normal completion and Unix signal handlers. */
export interface ProcessShutdown {
  /** Start or join graceful disposal before allowing natural completion with `code`. */
  shutdown(code: number): Promise<void>
  /** Start graceful disposal followed by exit, or force exit when shutdown is already running. */
  interrupt(code: number): void
  /**
   * Register a scoped minimum disposal grace window and failure-exit policy for supervised daemons.
   * Profiles that never register keep the default 5 s grace and exit code behavior unchanged.
   * @param options - Requested grace window and incomplete-drain failure behavior.
   * @returns Disposer releasing this grace requirement.
   */
  registerGrace(options: ProcessShutdownGraceOptions): () => void
  /**
   * Mark the active shutdown as failed so a registered `failOnIncomplete` policy exits non-zero
   * even when the plugin tree catches effect-disposer rejections.
   * @param reason - Optional drain failure cause.
   */
  reportFailure(reason?: unknown): void
}

/**
 * Create one process-exit controller around an application disposer.
 * @param dispose - Whole-application teardown that resolves at quiescence.
 * @param forceExit - Function that exits the process immediately, replaceable by tests.
 * @param complete - Function that records the natural completion code, replaceable by tests.
 * @param timeoutMs - Grace before forced exit, replaceable by tests.
 * @returns A controller whose normal calls coalesce and whose repeated signal call escalates.
 */
export function createProcessShutdown(
  dispose: () => Promise<void>,
  forceExit: (code: number) => void = (code) => { process.exit(code) },
  complete: (code: number) => void = (code) => { process.exitCode = code },
  timeoutMs = PROCESS_SHUTDOWN_TIMEOUT_MS,
): ProcessShutdown {
  let pending: Promise<void> | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  let completed = false
  let forceExited = false
  let drainFailed = false
  const gracePolicies = new Set<ProcessShutdownGraceOptions>()

  const clearExitTimeout = (): void => {
    /* v8 ignore else -- shutdown() arms the timer before any asynchronous exit path can run. */
    if (timeout !== undefined) clearTimeout(timeout)
  }

  const forceExitOnce = (code: number): void => {
    if (forceExited) return
    forceExited = true
    clearExitTimeout()
    forceExit(code)
  }

  const completeOnce = (code: number): void => {
    if (completed || forceExited) return
    completed = true
    clearExitTimeout()
    complete(code)
  }

  const start = (code: number, forceAfterDispose: boolean): Promise<void> => {
    if (pending !== undefined) return pending
    let effectiveTimeoutMs = timeoutMs
    let failOnIncomplete = false
    for (const policy of gracePolicies) {
      if (Number.isFinite(policy.timeoutMs) && policy.timeoutMs > effectiveTimeoutMs) {
        effectiveTimeoutMs = policy.timeoutMs
      }
      if (policy.failOnIncomplete === true) failOnIncomplete = true
    }
    const incompleteCode = failOnIncomplete && code === 0 ? 1 : code
    timeout = setTimeout(() => { forceExitOnce(incompleteCode) }, effectiveTimeoutMs)
    pending = Promise.resolve().then(dispose).then(
      () => {
        const settledCode = drainFailed && failOnIncomplete && code === 0 ? 1 : code
        if (forceAfterDispose) forceExitOnce(settledCode)
        else completeOnce(settledCode)
      },
      () => { forceExitOnce(incompleteCode) },
    )
    return pending
  }

  return {
    shutdown(code) {
      return start(code, false)
    },
    interrupt(code) {
      if (pending !== undefined) {
        forceExitOnce(code)
        return
      }
      void start(code, true)
    },
    registerGrace(options) {
      gracePolicies.add(options)
      return () => { gracePolicies.delete(options) }
    },
    reportFailure() {
      drainFailed = true
    },
  }
}
