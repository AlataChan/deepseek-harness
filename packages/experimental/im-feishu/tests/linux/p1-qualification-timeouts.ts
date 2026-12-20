/**
 * Shared test-only timeout policy, sanitized stage diagnostics, and failure-safe
 * container cleanup helpers for the installed Linux P1 qualification harnesses.
 *
 * Keeps native host limits unchanged while applying bounded, explicit slow-emulator
 * budgets when an ARM64 host executes an x64 Linux release tarball under emulation.
 */

/** Default native HTTPS admin client timeout (matches `RemoteResidentAdminClient` default). */
export const DEFAULT_NATIVE_ADMIN_CLIENT_TIMEOUT_MS = 15_000

/** Default native assignment settlement wait budget (matches prior 200 x 150ms loop). */
export const DEFAULT_NATIVE_ASSIGNMENT_WAIT_TIMEOUT_MS = 30_000

/** Default poll interval for assignment settlement loops in installed qualification scripts. */
export const DEFAULT_ASSIGNMENT_POLL_INTERVAL_MS = 150

/** Minimum allowed value for `DSH_QUALIFY_ASSIGNMENT_WAIT_TIMEOUT_MS`. */
export const MIN_ASSIGNMENT_WAIT_TIMEOUT_MS = 10_000

/** Maximum allowed value for `DSH_QUALIFY_ASSIGNMENT_WAIT_TIMEOUT_MS`. */
export const MAX_ASSIGNMENT_WAIT_TIMEOUT_MS = 300_000

/** Default native Docker container cleanup timeout in milliseconds. */
export const DEFAULT_NATIVE_CLEANUP_TIMEOUT_MS = 30_000

const MAX_SANITIZED_DETAIL_CHARS = 2_000

/**
 * Detect whether an ARM64 host is running an emulated x64 Linux release tarball.
 *
 * @param tarballPath - Path to the Linux release tarball under test.
 * @param hostArch - Host CPU architecture (defaults to `process.arch`).
 * @returns True when running an x64/x86_64/amd64 tarball on an `arm64` host.
 */
export function isEmulatedX64Tarball(
  tarballPath: string,
  hostArch: string = process.arch,
): boolean {
  return hostArch === 'arm64' && /(?:^|[-_])(x64|x86_64|amd64)(?:[-_.]|$)/i.test(tarballPath)
}

/**
 * Parse a bounded millisecond timeout from an environment variable.
 *
 * @param envVar - Environment variable name.
 * @param fallbackMs - Default timeout when the variable is unset.
 * @param env - Environment map to inspect.
 * @returns Integer millisecond timeout within `[30000, 1800000]`.
 */
export function resolveBoundedTimeoutMs(
  envVar: string,
  fallbackMs: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[envVar]?.trim()
  if (!raw) return fallbackMs
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 30_000 || parsed > 1_800_000) {
    throw new Error(`${envVar} must be a finite integer in [30000, 1800000], got '${raw}'`)
  }
  return Math.trunc(parsed)
}

/**
 * Resolve the bounded HTTPS admin client timeout for the target release tarball.
 *
 * Preserves the native `15000ms` default unless `DSH_QUALIFY_ADMIN_CLIENT_TIMEOUT_MS`
 * is explicitly set, an emulated x64 tarball is running on an ARM64 host, or the outer
 * Docker command timeout exceeds `300000ms`.
 *
 * @param tarballPath - Path to the Linux release tarball under test.
 * @param dockerCmdTimeoutMs - Outer Docker command timeout in milliseconds.
 * @param env - Environment map to inspect.
 * @param hostArch - Host CPU architecture (defaults to `process.arch`).
 * @returns Integer millisecond timeout within `[5000, 60000]`.
 */
export function resolveAdminClientTimeoutMs(
  tarballPath: string,
  dockerCmdTimeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
  hostArch: string = process.arch,
): number {
  const raw = env['DSH_QUALIFY_ADMIN_CLIENT_TIMEOUT_MS']?.trim()
  if (raw) {
    const parsed = Number(raw)
    if (!Number.isFinite(parsed) || parsed < 5_000 || parsed > 60_000) {
      throw new Error(`DSH_QUALIFY_ADMIN_CLIENT_TIMEOUT_MS must be in [5000, 60000], got '${raw}'`)
    }
    return Math.trunc(parsed)
  }
  if (isEmulatedX64Tarball(tarballPath, hostArch)) {
    return Math.min(60_000, Math.max(45_000, Math.round(dockerCmdTimeoutMs / 10)))
  }
  if (dockerCmdTimeoutMs > 300_000) {
    return Math.min(60_000, Math.max(DEFAULT_NATIVE_ADMIN_CLIENT_TIMEOUT_MS, Math.round(dockerCmdTimeoutMs / 10)))
  }
  return DEFAULT_NATIVE_ADMIN_CLIENT_TIMEOUT_MS
}

/**
 * Resolve the bounded assignment settlement wait deadline for installed qualification loops.
 *
 * Preserves the native `30000ms` limit unchanged unless `DSH_QUALIFY_ASSIGNMENT_WAIT_TIMEOUT_MS`
 * is explicitly set or an emulated x64 tarball is running on an ARM64 host (`[120000, 180000]`).
 *
 * @param tarballPath - Path to the Linux release tarball under test.
 * @param dockerCmdTimeoutMs - Outer Docker command timeout in milliseconds.
 * @param env - Environment map to inspect.
 * @param hostArch - Host CPU architecture (defaults to `process.arch`).
 * @returns Integer millisecond deadline within `[10000, 300000]`.
 */
export function resolveAssignmentSettleTimeoutMs(
  tarballPath: string,
  dockerCmdTimeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
  hostArch: string = process.arch,
): number {
  const raw = env['DSH_QUALIFY_ASSIGNMENT_WAIT_TIMEOUT_MS']?.trim()
  if (raw) {
    const parsed = Number(raw)
    if (
      !Number.isFinite(parsed)
      || parsed < MIN_ASSIGNMENT_WAIT_TIMEOUT_MS
      || parsed > MAX_ASSIGNMENT_WAIT_TIMEOUT_MS
    ) {
      throw new Error(
        `DSH_QUALIFY_ASSIGNMENT_WAIT_TIMEOUT_MS must be in [${MIN_ASSIGNMENT_WAIT_TIMEOUT_MS}, ${MAX_ASSIGNMENT_WAIT_TIMEOUT_MS}], got '${raw}'`,
      )
    }
    return Math.trunc(parsed)
  }
  if (isEmulatedX64Tarball(tarballPath, hostArch)) {
    return Math.min(180_000, Math.max(120_000, Math.round(dockerCmdTimeoutMs / 2)))
  }
  return DEFAULT_NATIVE_ASSIGNMENT_WAIT_TIMEOUT_MS
}

/**
 * Resolve the outer `docker exec` timeout for multi-step embedded Node qualification stages.
 *
 * Keeps native execution at `dockerCmdTimeoutMs`; on emulated x64 allows up to
 * `Math.max(dockerCmdTimeoutMs, dockerInstallTimeoutMs)` so bounded inner waits
 * are not prematurely terminated by the single-command wrapper.
 *
 * @param tarballPath - Path to the Linux release tarball under test.
 * @param dockerCmdTimeoutMs - Bounded regular Docker command timeout in milliseconds.
 * @param dockerInstallTimeoutMs - Bounded long install/upgrade Docker timeout in milliseconds.
 * @param hostArch - Host CPU architecture (defaults to `process.arch`).
 * @returns Outer stage timeout in milliseconds.
 */
export function resolveQualificationStageExecTimeoutMs(
  tarballPath: string,
  dockerCmdTimeoutMs: number,
  dockerInstallTimeoutMs: number,
  hostArch: string = process.arch,
): number {
  if (isEmulatedX64Tarball(tarballPath, hostArch)) {
    return Math.max(dockerCmdTimeoutMs, dockerInstallTimeoutMs)
  }
  return dockerCmdTimeoutMs
}

/**
 * Resolve the container cleanup `docker rm -f` timeout.
 *
 * Keeps `30000ms` on native hosts and aligns with the bounded emulated x64 client timeout
 * when tearing down containers under QEMU emulation.
 *
 * @param tarballPath - Path to the Linux release tarball under test.
 * @param adminClientTimeoutMs - Resolved admin client timeout in milliseconds.
 * @param hostArch - Host CPU architecture (defaults to `process.arch`).
 * @returns Container cleanup timeout in milliseconds.
 */
export function resolveContainerCleanupTimeoutMs(
  tarballPath: string,
  adminClientTimeoutMs: number,
  hostArch: string = process.arch,
): number {
  if (isEmulatedX64Tarball(tarballPath, hostArch)) {
    return Math.max(DEFAULT_NATIVE_CLEANUP_TIMEOUT_MS, adminClientTimeoutMs)
  }
  return DEFAULT_NATIVE_CLEANUP_TIMEOUT_MS
}

const RUNTIME_ERROR_LINE_RE = new RegExp(
  '^(?:[A-Z][A-Za-z0-9_]*Error|Error|SyntaxError|TypeError|RangeError|AssertionError'
  + '|Unhandled|file:///|node:|\\[eval\\]|\\s+at\\s)',
)

const SENSITIVE_FIELD_NAMES = [
  'deviceToken',
  'sessionToken',
  'adminToken',
  'bobOldToken',
  'bobBetaToken',
  'aliceDeviceToken',
  'carolToken',
  'bobToken',
  'daveToken',
  'privateKeyPem',
  'caCertPem',
  'inviteCode',
  'verificationCode',
  'signatureBase64',
  'authorization',
  'apiKey',
  'password',
  'secret',
].join('|')

const SENSITIVE_JSON_FIELD_RE = new RegExp(
  `("(?:${SENSITIVE_FIELD_NAMES})"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`,
  'gi',
)

const SENSITIVE_KV_FIELD_RE = new RegExp(
  `\\b(${SENSITIVE_FIELD_NAMES})\\s*=\\s*([^\\s,;\\])}'"]+)`,
  'gi',
)

/**
 * Redact credentials, PEM material, and embedded inline script payloads from failure diagnostics.
 *
 * @param raw - Raw error message or subprocess stderr text.
 * @returns Sanitized diagnostic string safe to log in CI/QA failure output.
 */
export function sanitizeQualificationFailureDetail(raw: string): string {
  let sanitized = raw.replace(/\r\n/g, '\n')
  // Strip PEM blocks before line filtering so multiline private keys/certificates are removed whole.
  sanitized = sanitized.replace(
    /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g,
    '[REDACTED_PEM]',
  )
  // Strip `execFile` "Command failed: docker ... -e <script>" preamble and any inline `-e` script body.
  const lines = sanitized.split('\n')
  const keptLines: string[] = []
  let skippingInlineScript = false
  for (const line of lines) {
    if (/^Command failed:\s*/i.test(line)) {
      if (/\s-e(?:\s|$)/.test(line) || line.includes('--input-type=module')) {
        skippingInlineScript = true
      }
      continue
    }
    if (skippingInlineScript) {
      // Stop skipping once Node prints an actual runtime error header or stack frame.
      if (RUNTIME_ERROR_LINE_RE.test(line)) {
        skippingInlineScript = false
      } else {
        continue
      }
    }
    if (/^\s*import\s+.*from\s+['"]\/opt\/octopus\//.test(line)) {
      continue
    }
    keptLines.push(line)
  }
  sanitized = keptLines.join('\n').trim()
  // Redact bearer tokens and credential/secret key-value fields in text or JSON.
  sanitized = sanitized
    .replace(/\bBearer\s+[a-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(SENSITIVE_JSON_FIELD_RE, '$1"[REDACTED]"')
    .replace(SENSITIVE_KV_FIELD_RE, '$1=[REDACTED]')
  if (sanitized.length > MAX_SANITIZED_DETAIL_CHARS) {
    sanitized = `${sanitized.slice(0, MAX_SANITIZED_DETAIL_CHARS)}...[truncated]`
  }
  return sanitized
}

/**
 * Format a failed qualification stage with suite name, stage name, elapsed duration,
 * and sanitized failure details (excluding credentials and embedded script text).
 *
 * @param input - Suite identifier, stage name, elapsed milliseconds, and thrown error.
 * @returns Sanitized `Error` describing the failed stage.
 */
export function formatQualificationStageError(input: {
  readonly suite: string
  readonly stage: string
  readonly elapsedMs: number
  readonly error: unknown
}): Error {
  const errObj = typeof input.error === 'object' && input.error !== null
    ? input.error as {
      readonly message?: unknown
      readonly code?: unknown
      readonly killed?: unknown
      readonly signal?: unknown
      readonly stderr?: unknown
    }
    : undefined
  const timedOut = errObj?.killed === true
    && (errObj.signal === 'SIGTERM' || errObj.signal === 'SIGKILL')
  const exitCode = typeof errObj?.code === 'number' || typeof errObj?.code === 'string'
    ? String(errObj.code)
    : undefined
  const signal = typeof errObj?.signal === 'string' ? errObj.signal : undefined
  const rawStderr = typeof errObj?.stderr === 'string' ? errObj.stderr : ''
  const rawMessage = typeof errObj?.message === 'string'
    ? errObj.message
    : (input.error instanceof Error ? input.error.message : String(input.error))
  const sanitizedStderr = sanitizeQualificationFailureDetail(rawStderr)
  const sanitizedMessage = sanitizeQualificationFailureDetail(rawMessage)
  const detail = sanitizedStderr.length > 0
    ? sanitizedStderr
    : (sanitizedMessage.length > 0 ? sanitizedMessage : 'Unknown stage failure')
  const meta: string[] = [`elapsedMs=${Math.max(0, Math.trunc(input.elapsedMs))}`]
  if (timedOut) meta.push('timedOut=true')
  if (exitCode !== undefined) meta.push(`exitCode=${exitCode}`)
  if (signal !== undefined) meta.push(`signal=${signal}`)
  return new Error(
    `[${input.suite}] Stage '${input.stage}' failed (${meta.join(', ')}): ${detail}`,
  )
}

/**
 * Execute one named qualification stage, annotating any failure with stage name and
 * elapsed duration while redacting credentials and embedded script text.
 *
 * @param suite - Qualification script identifier.
 * @param stage - Human-readable stage identifier.
 * @param fn - Async stage body.
 * @param now - Optional monotonic clock for deterministic unit tests.
 * @returns Stage result.
 */
export async function runQualificationStage<T>(
  suite: string,
  stage: string,
  fn: () => Promise<T>,
  now: () => number = () => Date.now(),
): Promise<T> {
  const startedAt = now()
  try {
    return await fn()
  } catch (error: unknown) {
    throw formatQualificationStageError({
      suite,
      stage,
      elapsedMs: Math.max(0, now() - startedAt),
      error,
    })
  }
}

/**
 * Remove a qualification container cleanly after completion or failure without masking
 * the primary error, retrying once if a slow or emulated Docker daemon returns a transient error.
 *
 * @param options - Container identifier, bounded timeout, removal hook, and optional warning logger.
 * @returns Structured cleanup outcome.
 */
export async function cleanupQualificationContainer(options: {
  readonly containerRef: string | undefined
  readonly timeoutMs: number
  readonly removeContainer: (containerRef: string, timeoutMs: number) => Promise<void>
  readonly onWarning?: (message: string) => void
}): Promise<{
  readonly attempted: boolean
  readonly removed: boolean
  readonly attempts: number
}> {
  if (!options.containerRef) {
    return { attempted: false, removed: false, attempts: 0 }
  }
  let lastError: unknown
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await options.removeContainer(options.containerRef, options.timeoutMs)
      return { attempted: true, removed: true, attempts: attempt }
    } catch (error: unknown) {
      lastError = error
      const detail = sanitizeQualificationFailureDetail(
        error instanceof Error ? error.message : String(error),
      )
      if (/No such container/i.test(detail)) {
        return { attempted: true, removed: true, attempts: attempt }
      }
    }
  }
  const warningDetail = sanitizeQualificationFailureDetail(
    lastError instanceof Error ? lastError.message : String(lastError),
  )
  options.onWarning?.(
    `Container cleanup for '${options.containerRef}' did not complete after 2 attempts (timeoutMs=${options.timeoutMs}): ${warningDetail}`,
  )
  return { attempted: true, removed: false, attempts: 2 }
}
