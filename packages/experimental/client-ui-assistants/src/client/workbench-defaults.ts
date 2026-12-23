/**
 * Pure schedule default helpers for the AI Employee Workbench UI.
 * @module @deepseek-ai/dsh-experimental-client-ui-assistants/client/workbench-defaults
 */

const FALLBACK_IANA_TIME_ZONE = 'UTC'

/**
 * Resolve the host browser's current IANA time zone name, falling back to UTC.
 * @returns IANA time zone identifier.
 */
export function defaultLocalTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || FALLBACK_IANA_TIME_ZONE
  } catch {
    return FALLBACK_IANA_TIME_ZONE
  }
}

/**
 * Return tomorrow's calendar date in YYYY-MM-DD format for one-time schedule inputs.
 * @returns ISO calendar date string.
 */
export function defaultTomorrowDate(): string {
  const tomorrow = new Date(Date.now() + 86_400_000)
  return tomorrow.toISOString().slice(0, 10)
}
