/**
 * Actionable, redacted fatal diagnostic formatting for isolated IM ingress and runtime processes.
 * Ensures systemd journald (`StandardError=journal`) records failure causes without leaking secrets or private paths.
 * @module @deepseek-ai/dsh-experimental-im-feishu/fatal-diagnostics
 */

const SECRET_ASSIGNMENT_REGEX = new RegExp([
  String.raw`\b(authorization|bearer|token|access[_-]?token|refresh[_-]?token|tenant[_-]?access[_-]?token`,
  String.raw`|api[_-]?key|app[_-]?secret|client[_-]?secret|password|passwd|secret|cookie)\s*[:=]\s*["']?[^\s"',;)]+["']?`,
].join(''), 'gi')
const BEARER_SPACE_REGEX = /\bBearer\s+[a-z0-9_./+=-]+/gi
const TOKEN_PREFIX_REGEX = new RegExp([
  String.raw`\b(?:sk-[A-Za-z0-9_-]{8,}|cli_[A-Za-z0-9_-]{8,}|t-[A-Za-z0-9_-]{8,}`,
  String.raw`|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b`,
].join(''), 'g')
const QUERY_SECRET_REGEX = /([?&](?:token|key|api_key|secret|access_token|password|sig|signature)=)[^&\s]+/gi
const PRIVATE_PATH_REGEX = /\/(?:Users|home|root|etc\/dsh-im)\/[^\s"',;)]+/g

const MAX_DIAGNOSTIC_LENGTH = 1000
const MAX_ERROR_DEPTH = 4
const MAX_AGGREGATE_ITEMS = 4

/**
 * Redact credentials, bearer tokens, secret assignments, query secrets, and private filesystem paths.
 * Collapses newlines so each diagnostic occupies one journal line.
 * @param text - Raw diagnostic message text.
 * @returns Single-line redacted text.
 */
export function redactDiagnosticText(text: string): string {
  return text
    .replace(SECRET_ASSIGNMENT_REGEX, '$1=[REDACTED]')
    .replace(BEARER_SPACE_REGEX, 'Bearer [REDACTED]')
    .replace(TOKEN_PREFIX_REGEX, '[REDACTED]')
    .replace(QUERY_SECRET_REGEX, '$1[REDACTED]')
    .replace(PRIVATE_PATH_REGEX, '[PATH]')
    .replace(/[\r\n]+/g, ' ')
    .trim()
}

/**
 * Format an error, AggregateError, or cause chain into one actionable redacted string.
 * @param error - Thrown value captured at a fatal or deferral diagnostic site.
 * @returns Bounded, single-line redacted diagnostic summary.
 */
export function formatRedactedDiagnosticError(error: unknown): string {
  const summary = formatNode(error, 0, new Set<unknown>())
  if (summary.length <= MAX_DIAGNOSTIC_LENGTH) return summary
  return `${summary.slice(0, MAX_DIAGNOSTIC_LENGTH - 3)}...`
}

/**
 * Emit one actionable redacted fatal error line to stderr/journal before process exit.
 * @param component - Process role emitting the fatal diagnostic.
 * @param message - Short context describing which operation failed.
 * @param error - Failure value to redact and summarize.
 * @param write - Optional sink override for unit testing; defaults to `process.stderr.write`.
 */
export function emitFatalDiagnostic(
  component: 'im-ingress' | 'im-runtime' | 'im-gateway',
  message: string,
  error: unknown,
  write: (line: string) => void = (line) => { process.stderr.write(line) },
): void {
  const line = `[${component}] ${redactDiagnosticText(message)}: ${formatRedactedDiagnosticError(error)}\n`
  try {
    write(line)
  } catch {
    // Broken or closed stderr pipe must never suppress the subsequent appExit(1).
  }
}

function formatNode(value: unknown, depth: number, seen: Set<unknown>): string {
  if (depth > MAX_ERROR_DEPTH) return '[max cause depth]'
  if (typeof value === 'string') {
    const cleaned = redactDiagnosticText(value)
    return cleaned === '' ? 'unknown failure' : cleaned
  }
  if (!(value instanceof Error)) return 'non-Error failure'
  if (seen.has(value)) return '[circular cause]'
  seen.add(value)

  const namePrefix = value.name && value.name !== 'Error' ? `${value.name}: ` : ''
  const code = readErrorCode(value)
  const codePrefix = code !== undefined ? `[${redactDiagnosticText(code)}] ` : ''
  const body = redactDiagnosticText(value.message)
  let formatted = `${namePrefix}${codePrefix}${body || 'unknown error'}`

  if (value instanceof AggregateError && value.errors.length > 0) {
    const shown = value.errors.slice(0, MAX_AGGREGATE_ITEMS).map(item => formatNode(item, depth + 1, seen))
    const extra = value.errors.length > MAX_AGGREGATE_ITEMS ? `; (+${value.errors.length - MAX_AGGREGATE_ITEMS} more)` : ''
    formatted += ` [${shown.join('; ')}${extra}]`
  }

  if (value.cause !== undefined) {
    formatted += ` (cause: ${formatNode(value.cause, depth + 1, seen)})`
  }
  return formatted
}

function readErrorCode(error: Error): string | undefined {
  if (!('code' in error)) return undefined
  const code: unknown = error.code
  return typeof code === 'string' && code.trim() !== '' ? code.trim() : undefined
}
