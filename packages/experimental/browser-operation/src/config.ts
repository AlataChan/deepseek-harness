/**
 * Configuration schema, explicit default resolution, and pre-spawn argument validation
 * for the constrained browser-operation capability.
 * @module @deepseek-ai/dsh-experimental-browser-operation/config
 */

import { isAbsolute, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'

/** Deployment configuration accepted by the browser-operation Host plugin. */
export interface BrowserOperationConfig {
  /** Enable or disable provider registration and tool admission without unloading. */
  enabled?: boolean
  /** Absolute runtime root for staged binaries, installation records, and isolated session dirs. */
  runtimeRoot?: string
  /** Absolute administrator-qualified `agent-browser` binary path; must match expectedBinarySha256. */
  binaryPath?: string
  /** Expected SHA-256 hex digest of the pinned `agent-browser` 0.43.0 binary. */
  expectedBinarySha256?: string
  /** Optional HTTPS (or loopback HTTP for tests) download URL override for the pinned binary. */
  downloadUrl?: string
  /** Absolute path to a packaged gzip copy of the pinned binary. */
  bundledArtifactPath?: string
  /** Optional absolute path to a qualified system Chromium/Chrome/Edge executable. */
  executablePath?: string
  /** Run Chromium in headless mode (default `true`). */
  headless?: boolean
  /** Per-action CLI timeout in milliseconds (default `25000`). */
  actionTimeoutMs?: number
  /** Grace period before `SIGKILL` during verified process cleanup in milliseconds (default `2500`). */
  shutdownGraceMs?: number
  /** Maximum UTF-8 characters retained in text tool outputs (default `24000`). */
  maxOutputChars?: number
  /** Maximum concurrent browser sessions admitted on this Host instance (default `4`). */
  maxConcurrentSessions?: number
  /** Install best-effort active-write network route aborts on open (default `true`). */
  blockActiveWrites?: boolean
  /** Installation download timeout in milliseconds (default `120000`). */
  installTimeoutMs?: number
}

/** Validated configuration with every deployment default resolved explicitly once. */
export interface ResolvedBrowserOperationConfig {
  readonly enabled: boolean
  readonly runtimeRoot: string
  readonly binaryPath?: string | undefined
  readonly expectedBinarySha256?: string | undefined
  readonly downloadUrl?: string | undefined
  readonly bundledArtifactPath?: string | undefined
  readonly executablePath?: string | undefined
  readonly headless: boolean
  readonly actionTimeoutMs: number
  readonly shutdownGraceMs: number
  readonly maxOutputChars: number
  readonly maxConcurrentSessions: number
  readonly blockActiveWrites: boolean
  readonly installTimeoutMs: number
}

/** Schemastery schema for Cordis Loader configuration validation. */
export const Config = z.object({
  enabled: z.boolean().default(true),
  runtimeRoot: z.string(),
  binaryPath: z.string(),
  expectedBinarySha256: z.string(),
  downloadUrl: z.string(),
  bundledArtifactPath: z.string(),
  executablePath: z.string(),
  headless: z.boolean().default(true),
  actionTimeoutMs: z.number().step(1).min(500).max(120000).default(25000),
  shutdownGraceMs: z.number().step(1).min(200).max(15000).default(2500),
  maxOutputChars: z.number().step(1).min(512).max(120000).default(24000),
  maxConcurrentSessions: z.number().step(1).min(1).max(16).default(4),
  blockActiveWrites: z.boolean().default(true),
  installTimeoutMs: z.number().step(1).min(1000).max(600000).default(120000),
})

const SHA256_HEX_RE = /^[a-f0-9]{64}$/iu

const FORBIDDEN_CALL_KEYS = new Set([
  'session',
  'namespace',
  'profile',
  'executable',
  'executablePath',
  'args',
  'cdp',
  'eval',
  'state',
  'restore',
  'userDataDir',
  'socketDir',
])

function assertOptionalAbsolutePath(value: string | undefined, field: string): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  if (!isAbsolute(trimmed)) {
    throw new Error(`browser-operation: ${field} must be an absolute path, got ${JSON.stringify(value)}`)
  }
  return resolve(trimmed)
}

function assertBoundedInt(value: number, min: number, max: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`browser-operation: ${field} must be an integer between ${min} and ${max}, got ${String(value)}`)
  }
  return value
}

function validateDownloadUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch (error) {
    throw new Error(`browser-operation: invalid downloadUrl ${JSON.stringify(raw)}`, { cause: error })
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('browser-operation: downloadUrl must not embed credentials')
  }
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error(`browser-operation: downloadUrl must use https:// (or http:// on loopback), got ${parsed.protocol}`)
  }
  return parsed.toString()
}

/**
 * Validate and explicitly resolve defaults for plugin configuration.
 * @param raw - Partial configuration provided by Cordis Loader or caller.
 * @returns Fully resolved configuration with validated paths, bounds, and digests.
 */
export function resolveConfig(raw: BrowserOperationConfig = {}): ResolvedBrowserOperationConfig {
  const parsed: BrowserOperationConfig = Config(raw)
  const runtimeRoot = assertOptionalAbsolutePath(parsed.runtimeRoot, 'runtimeRoot')
    ?? resolve(dshHomePath('runtimes', 'browser-operation'))
  const binaryPath = assertOptionalAbsolutePath(parsed.binaryPath, 'binaryPath')
  const executablePath = assertOptionalAbsolutePath(parsed.executablePath, 'executablePath')
  const downloadUrl = validateDownloadUrl(parsed.downloadUrl)
  const bundledArtifactPath = assertOptionalAbsolutePath(parsed.bundledArtifactPath, 'bundledArtifactPath')
  const rawDigest = parsed.expectedBinarySha256?.trim()
  let expectedBinarySha256: string | undefined
  if (rawDigest !== undefined && rawDigest.length > 0) {
    if (!SHA256_HEX_RE.test(rawDigest)) {
      throw new Error('browser-operation: expectedBinarySha256 must be a 64-character hex SHA-256 digest')
    }
    expectedBinarySha256 = rawDigest.toLowerCase()
  }
  if (bundledArtifactPath !== undefined
    && (binaryPath !== undefined || downloadUrl !== undefined || expectedBinarySha256 !== undefined)) {
    throw new Error('browser-operation: bundledArtifactPath uses the pinned binary digest and cannot be combined with binary overrides')
  }
  return {
    enabled: parsed.enabled ?? true,
    runtimeRoot,
    ...(binaryPath !== undefined ? { binaryPath } : {}),
    ...(expectedBinarySha256 !== undefined ? { expectedBinarySha256 } : {}),
    ...(downloadUrl !== undefined ? { downloadUrl } : {}),
    ...(bundledArtifactPath !== undefined ? { bundledArtifactPath } : {}),
    ...(executablePath !== undefined ? { executablePath } : {}),
    headless: parsed.headless ?? true,
    actionTimeoutMs: assertBoundedInt(parsed.actionTimeoutMs ?? 25000, 500, 120000, 'actionTimeoutMs'),
    shutdownGraceMs: assertBoundedInt(parsed.shutdownGraceMs ?? 2500, 200, 15000, 'shutdownGraceMs'),
    maxOutputChars: assertBoundedInt(parsed.maxOutputChars ?? 24000, 512, 120000, 'maxOutputChars'),
    maxConcurrentSessions: assertBoundedInt(parsed.maxConcurrentSessions ?? 4, 1, 16, 'maxConcurrentSessions'),
    blockActiveWrites: parsed.blockActiveWrites ?? true,
    installTimeoutMs: assertBoundedInt(parsed.installTimeoutMs ?? 120000, 1000, 600000, 'installTimeoutMs'),
  }
}

/**
 * Reject any caller/model attempt to override fixed session, profile, executable, or raw CLI arguments.
 * @param raw - Argument object supplied to a tool/service entry point.
 */
export function assertNoForbiddenOverrides(raw: object): void {
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_CALL_KEYS.has(key)) {
      throw new Error(`browser-operation: forbidden override parameter "${key}" rejected before spawn`)
    }
  }
}

/**
 * Validate and normalize an HTTP(S) URL without embedded credentials.
 * @param rawUrl - Candidate URL from tool input or extracted `href` attribute.
 * @returns Normalized `http:` or `https:` URL string.
 */
export function validateHttpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0 || /[\r\n\0]/u.test(trimmed)) {
    throw new Error('browser-operation: invalid URL')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch (error) {
    throw new Error(`browser-operation: invalid URL ${JSON.stringify(scrubUrlCredentials(trimmed))}`, { cause: error })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`browser-operation: disallowed URL protocol "${parsed.protocol}" (only http/https permitted)`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('browser-operation: URLs containing embedded credentials are rejected')
  }
  return parsed.toString()
}

/**
 * Validate a snapshot element ref (`eN` or `@eN`).
 * @param ref - Element ref string.
 * @returns Normalized `@eN` token.
 */
export function validateRef(ref: string): string {
  const clean = ref.startsWith('@') ? ref.slice(1) : ref
  if (!/^e\d+$/u.test(clean)) {
    throw new Error(`browser-operation: invalid element ref "${ref}" (expected e<digits>)`)
  }
  return `@${clean}`
}

/**
 * Validate a browser tab identifier (`tN`).
 * @param tabId - Tab identifier string.
 * @returns Validated `tN` token.
 */
export function validateTabId(tabId: string): string {
  if (!/^t\d+$/u.test(tabId)) {
    throw new Error(`browser-operation: invalid tabId "${tabId}" (expected t<digits>)`)
  }
  return tabId
}

/**
 * Validate a CSS selector argument against control characters and excessive length.
 * @param selector - CSS selector string.
 * @returns Validated selector string.
 */
export function validateSelector(selector: string): string {
  if (selector.length === 0 || selector.length > 256 || /[\r\n\0]/u.test(selector)) {
    throw new Error('browser-operation: invalid CSS selector')
  }
  return selector
}

/**
 * Redact embedded URL userinfo and obvious token/secret key-value pairs from diagnostic text.
 * @param text - Raw diagnostic or CLI stderr text.
 * @returns Scrubbed text safe for tool output and logs.
 */
export function scrubUrlCredentials(text: string): string {
  return text
    .replace(/([a-z][a-z+.-]*:\/\/)([^/\s:@]+:[^/\s@]+@)/giu, '$1[redacted]@')
    .replace(/\b(DEEPSEEK_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|AUTHORIZATION|BEARER|COOKIE|SET-COOKIE)\s*[:=]\s*\S+/giu, '$1=[redacted]')
}
