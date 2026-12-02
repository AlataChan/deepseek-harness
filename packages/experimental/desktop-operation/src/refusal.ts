/**
 * Permission and stale-ref classification for desktop operation.
 * Neither path edits TCC or starts a permission guide.
 * Sentences come from {@link desktopOperationCopy}.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/refusal
 */

import { desktopOperationCopy, type DesktopOperationLocale } from './copy.ts'
import { assertNeverBackend, isDesktopOperationPlatform, type DesktopOperationBackend } from './platform.ts'

/** Outcome of a startup permission probe, including non-spawning lease contention (`'busy'`). */
export type PermissionProbeOutcome = 'ready' | 'denied' | 'unavailable' | 'busy'

/**
 * Whether a native permission state is a denial.
 * `granted` and `unknown` are not denials.
 * @param state - permission `state` string from `agent-desktop status`.
 * @returns true for every other state, including a synthetic `denied`.
 */
export function isPermissionDenial(state: string): boolean {
  return state !== 'granted' && state !== 'unknown'
}

/**
 * Whether a tool error is the skill's stale-ref class.
 * @param error - tool error object. Only `code` is read.
 * @returns true when `code` is `STALE_REF`.
 */
export function isStaleRef(error: { readonly code?: string }): boolean {
  return error.code === 'STALE_REF'
}

/**
 * Description the existing preset card shows for this host.
 * @param options - platform support, permission denial, and the packaged fallback sentence.
 * @returns the status sentence, or the fallback when the host can run.
 */
export function publishedDescription(options: {
  readonly supported: boolean
  readonly permissionDenied: boolean
  readonly fallback: string
  readonly locale?: DesktopOperationLocale
  readonly backend?: DesktopOperationBackend
}): string {
  const copy = desktopOperationCopy[options.locale ?? 'zh']
  const backend = options.backend ?? 'agent-desktop'
  if (!options.supported) {
    return backend === 'cua-driver' ? copy.cuaPlatformUnsupported : copy.platformUnsupported
  }
  if (options.permissionDenied) {
    return backend === 'cua-driver' ? copy.cuaPermissionDeniedMacos : copy.permissionDenied
  }
  return options.fallback
}

function isPackagedDefaultDescription(text: string): boolean {
  return text === desktopOperationCopy.zh.readyMacos
    || text === desktopOperationCopy.en.readyMacos
    || text === desktopOperationCopy.zh.readyWindows
    || text === desktopOperationCopy.en.readyWindows
}

/**
 * Roster description for one host tuple and a status probe.
 * The default locale is Chinese because the preset card shows this string verbatim.
 * When `probe` is `'busy'`, retains `lastKnownProbe` if available or publishes `leaseBusy`.
 * Replaces the unmodified packaged Mac sentence with `readyWindows` on `win32` so a copied preset never shows Mac wording on Windows.
 * @param input - platform tuple, backend, packaged fallback, probe result, and optional prior permission state.
 * @returns the sentence `register` publishes.
 */
export function desktopOperationDescription(input: {
  readonly platform: NodeJS.Platform
  readonly arch: string
  readonly fallback: string
  readonly probe: PermissionProbeOutcome
  readonly locale?: DesktopOperationLocale
  readonly backend?: DesktopOperationBackend
  readonly lastKnownProbe?: 'ready' | 'denied'
}): string {
  const copy = desktopOperationCopy[input.locale ?? 'zh']
  const backend = input.backend ?? 'agent-desktop'
  if (!isDesktopOperationPlatform(input.platform, input.arch, backend)) {
    return backend === 'cua-driver' ? copy.cuaPlatformUnsupported : copy.platformUnsupported
  }
  const effectiveProbe: 'ready' | 'denied' | 'unavailable' | 'busy' = input.probe === 'busy' && input.lastKnownProbe !== undefined
    ? input.lastKnownProbe
    : input.probe
  if (effectiveProbe === 'busy') return copy.leaseBusy
  if (effectiveProbe === 'unavailable') {
    switch (backend) {
      case 'agent-desktop':
        return copy.statusUnavailable
      case 'cua-driver':
        return copy.cuaStatusUnavailable
      /* v8 ignore next 2 -- closed-union exhaustiveness guard */
      default:
        return assertNeverBackend(backend)
    }
  }
  if (effectiveProbe === 'denied') {
    return backend === 'cua-driver' ? copy.cuaPermissionDeniedMacos : copy.permissionDenied
  }
  if (isPackagedDefaultDescription(input.fallback)) {
    return input.platform === 'win32' ? copy.readyWindows : copy.readyMacos
  }
  return input.fallback
}

/** A status payload that parsed as JSON but is not a permission map. */
export class StatusPayloadError extends Error {
  /**
   * @param message - stable misclassification sentence.
   */
  constructor(message = 'desktop-operation: status payload is missing a permission map') {
    super(message)
    this.name = 'StatusPayloadError'
  }
}

/**
 * Classify one `agent-desktop status` payload.
 * Empty stdout, non-JSON, an empty `data.permissions` map, and JSON without a well-formed map are unavailable.
 * `granted` and `unknown` are not denials. Any other string state is a denial.
 * @param stdout - status stdout, or undefined when the process did not finish with output.
 * @returns `ready` only for a non-empty permission map whose states are all `granted` or `unknown`.
 * @throws {Error} when classification fails for a reason other than syntax or payload shape.
 */
export function statusProbe(stdout: string | undefined): 'ready' | 'denied' | 'unavailable' {
  if (stdout === undefined || stdout.trim() === '') return 'unavailable'
  try {
    return permissionDeniedFromStatus(stdout) ? 'denied' : 'ready'
  } catch (error: unknown) {
    if (error instanceof SyntaxError || error instanceof StatusPayloadError) return 'unavailable'
    throw error
  }
}

/**
 * Read permission states from one `agent-desktop status` stdout payload.
 * @param stdout - the command's stdout.
 * @returns true when any permission state is a denial.
 * @throws {SyntaxError} when the payload is not JSON.
 * @throws {StatusPayloadError} when JSON has no well-formed `data.permissions` map.
 */
export function permissionDeniedFromStatus(stdout: string): boolean {
  const parsed: unknown = JSON.parse(stdout)
  const states = permissionStates(parsed)
  if (states === undefined) throw new StatusPayloadError()
  return states.some(state => isPermissionDenial(state))
}

/**
 * Classify a Cua Driver MCP `tools/call` `check_permissions({ prompt: false })` result object.
 * Requires a non-error MCP result carrying boolean permission flags (`accessibility`, plus optional
 * `screen_recording` and `input_simulation` when present on the platform).
 * @param mcpResult - JSON-RPC `result` payload from `tools/call` `check_permissions`.
 * @returns `'ready'` when all reported boolean permissions are `true`, `'denied'` when any is `false`,
 *   or `'unavailable'` when malformed or errored.
 */
export function classifyCuaPermissionResult(mcpResult: unknown): 'ready' | 'denied' | 'unavailable' {
  if (!isPlainObject(mcpResult)) return 'unavailable'
  if (mcpResult.isError === true) return 'unavailable'
  const structured = extractCuaPermissionRecord(mcpResult)
  if (structured === undefined) return 'unavailable'
  if (typeof structured.accessibility !== 'boolean') return 'unavailable'
  const flags: boolean[] = [structured.accessibility]
  if ('screen_recording' in structured) {
    if (typeof structured.screen_recording !== 'boolean') return 'unavailable'
    flags.push(structured.screen_recording)
  }
  if ('input_simulation' in structured) {
    if (typeof structured.input_simulation !== 'boolean') return 'unavailable'
    flags.push(structured.input_simulation)
  }
  return flags.every(Boolean) ? 'ready' : 'denied'
}

function extractCuaPermissionRecord(mcpResult: Record<string, unknown>): Record<string, unknown> | undefined {
  if (isPlainObject(mcpResult.structuredContent)) {
    return mcpResult.structuredContent
  }
  if (!Array.isArray(mcpResult.content)) return undefined
  for (const item of mcpResult.content) {
    if (!isPlainObject(item) || item.type !== 'text' || typeof item.text !== 'string') continue
    try {
      const parsed: unknown = JSON.parse(item.text)
      if (isPlainObject(parsed)) return parsed
    } catch (_syntaxError: unknown) {
      // Ignore non-JSON text blocks and continue scanning.
    }
  }
  return undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function permissionStates(parsed: unknown): readonly string[] | undefined {
  if (typeof parsed !== 'object' || parsed === null || !('data' in parsed)) return undefined
  const data = parsed.data
  if (typeof data !== 'object' || data === null || !('permissions' in data)) return undefined
  const permissions = data.permissions
  if (typeof permissions !== 'object' || permissions === null || Array.isArray(permissions)) return undefined
  const states: string[] = []
  const values: unknown[] = Object.values(permissions)
  for (const value of values) {
    if (typeof value !== 'object' || value === null || !('state' in value) || typeof value.state !== 'string') return undefined
    states.push(value.state)
  }
  if (states.length === 0) return undefined
  return states
}
