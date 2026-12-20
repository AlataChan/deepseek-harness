/**
 * Explicit Feishu text command parsing and task-scoped permit verification for
 * Phase A public web search and public HTTP fetch.
 *
 * Host intake parses authenticated text after removing a verified bot mention.
 * Provider dispatch compares the exact normalized literal query or canonical URL
 * against the active task's permit; model-derived alternatives, history, files,
 * attachments, credentials, and cross-task approvals are rejected.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/web-command-permit
 */

import type { OptionalWebCapability } from './cloud-release.ts'

/** Maximum character length for one explicit literal web search query. */
export const MAX_PUBLIC_WEB_QUERY_CHARS = 256

/** Maximum character length for one explicit literal public HTTP(S) URL. */
export const MAX_PUBLIC_WEB_URL_CHARS = 2048

const SEARCH_COMMAND_PREFIX = '搜索公开网页'
const FETCH_COMMAND_PREFIX = '读取公开网页'
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/
const UNDISCLOSED_FLAG_PATTERN = /(?:^|[ \t])--[a-zA-Z0-9_-]/
const EMBEDDED_COMMAND_PATTERN = /(?:搜索公开网页|读取公开网页)[：:]/

/** Machine-readable rejection code for malformed explicit public web commands. */
export type WebCommandRejectionCode =
  | 'MULTILINE_COMMAND'
  | 'EMPTY_QUERY'
  | 'QUERY_TOO_LONG'
  | 'UNDISCLOSED_ARGUMENTS'
  | 'EMPTY_URL'
  | 'URL_TOO_LONG'
  | 'INVALID_URL'
  | 'CONTROL_CHARACTERS'

/** Result of parsing one authenticated inbound Feishu text message for an explicit web command. */
export type ParsedFeishuWebCommand =
  | { readonly kind: 'none' }
  | { readonly kind: 'search'; readonly query: string }
  | { readonly kind: 'fetch'; readonly url: string }
  | {
    readonly kind: 'invalid'
    readonly command: 'search' | 'fetch'
    readonly code: WebCommandRejectionCode
    readonly reason: string
    readonly guidance: string
  }

/**
 * Normalize one literal search query for permit creation and exact provider-dispatch matching.
 *
 * @param raw - Untrusted query text.
 * @returns Normalized single-line literal query, or a closed rejection reason.
 */
export function normalizePublicWebQuery(
  raw: string,
): { readonly ok: true; readonly query: string } | { readonly ok: false; readonly code: WebCommandRejectionCode; readonly reason: string } {
  if (/[\r\n]/.test(raw)) {
    return { ok: false, code: 'MULTILINE_COMMAND', reason: 'Public web search command must be a single line' }
  }
  if (CONTROL_CHAR_PATTERN.test(raw)) {
    return { ok: false, code: 'CONTROL_CHARACTERS', reason: 'Public web search query cannot contain control characters' }
  }
  const normalized = raw.replace(/[ \t]+/g, ' ').trim()
  if (normalized.length === 0) {
    return { ok: false, code: 'EMPTY_QUERY', reason: 'Public web search query cannot be empty' }
  }
  if (Array.from(normalized).length > MAX_PUBLIC_WEB_QUERY_CHARS) {
    return {
      ok: false,
      code: 'QUERY_TOO_LONG',
      reason: `Public web search query exceeds ${MAX_PUBLIC_WEB_QUERY_CHARS} characters`,
    }
  }
  if (UNDISCLOSED_FLAG_PATTERN.test(normalized) || EMBEDDED_COMMAND_PATTERN.test(normalized)) {
    return {
      ok: false,
      code: 'UNDISCLOSED_ARGUMENTS',
      reason: 'Public web search command cannot contain extra flags or chained commands',
    }
  }
  return { ok: true, query: normalized }
}

/**
 * Canonicalize one public HTTP(S) URL for permit creation and exact provider-dispatch matching.
 * Strips URL fragments, rejects non-HTTP(S) schemes, credentials, whitespace, and control chars.
 *
 * @param raw - Untrusted URL string.
 * @returns Canonical URL string, or a closed rejection reason.
 */
export function canonicalizePublicWebUrl(
  raw: string,
): { readonly ok: true; readonly url: string } | { readonly ok: false; readonly code: WebCommandRejectionCode; readonly reason: string } {
  if (/[\r\n]/.test(raw)) {
    return { ok: false, code: 'MULTILINE_COMMAND', reason: 'Public web fetch command must be a single line' }
  }
  if (CONTROL_CHAR_PATTERN.test(raw)) {
    return { ok: false, code: 'CONTROL_CHARACTERS', reason: 'Public web fetch URL cannot contain control characters' }
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return { ok: false, code: 'EMPTY_URL', reason: 'Public web fetch URL cannot be empty' }
  }
  if (/[ \t\u00a0\u3000]/.test(trimmed)) {
    return {
      ok: false,
      code: 'UNDISCLOSED_ARGUMENTS',
      reason: 'Public web fetch command accepts exactly one URL without extra arguments',
    }
  }
  if (trimmed.length > MAX_PUBLIC_WEB_URL_CHARS) {
    return {
      ok: false,
      code: 'URL_TOO_LONG',
      reason: `Public web fetch URL exceeds ${MAX_PUBLIC_WEB_URL_CHARS} characters`,
    }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, code: 'INVALID_URL', reason: 'Public web fetch requires a valid http:// or https:// URL' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, code: 'INVALID_URL', reason: 'Public web fetch allows only http:// and https:// URLs' }
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, code: 'INVALID_URL', reason: 'Public web fetch URLs cannot contain embedded credentials' }
  }
  parsed.hash = ''
  if (parsed.href.length > MAX_PUBLIC_WEB_URL_CHARS) {
    return {
      ok: false,
      code: 'URL_TOO_LONG',
      reason: `Public web fetch URL exceeds ${MAX_PUBLIC_WEB_URL_CHARS} characters`,
    }
  }
  return { ok: true, url: parsed.href }
}

/**
 * Format localized Chinese command instructions telling a Feishu requester how to authorize
 * a public web search or public link read in a new message.
 *
 * @param enabled - Effective optional web capabilities available on the current employee and audience.
 * @returns Localized command usage instructions.
 */
export function formatPublicWebCommandGuidance(enabled: readonly OptionalWebCapability[]): string {
  const hasSearch = enabled.includes('web_search')
  const hasFetch = enabled.includes('web_fetch')
  if (hasSearch && hasFetch) {
    return '如需访问公开网页，请单独发送单行指令：「搜索公开网页：<关键词>」或「读取公开网页：<https://example.org/page>」。每次仅限一个关键词或一个链接，不支持多行或附加参数。'
  }
  if (hasSearch) {
    return '如需搜索公开网页，请单独发送单行指令：「搜索公开网页：<关键词>」（仅限一个关键词，不支持多行或附加参数）。'
  }
  if (hasFetch) {
    return '如需读取公开链接，请单独发送单行指令：「读取公开网页：<https://example.org/page>」（仅限一个 http/https 链接，不支持多行或附加参数）。'
  }
  return '当前云端员工未启用公开网页访问权限。'
}

/**
 * Parse one authenticated Feishu text message (after verified bot-mention removal)
 * into an explicit public web command, an invalid-command rejection, or `none` for
 * ordinary natural-language prompts.
 *
 * @param rawText - Message text with verified bound-bot mention already stripped.
 * @returns Parsed command, structured invalid rejection, or `none`.
 */
export function parseFeishuPublicWebCommand(rawText: string): ParsedFeishuWebCommand {
  const hasNewline = /[\r\n]/.test(rawText)
  if (hasNewline) {
    const lines = rawText.split(/\r?\n/)
    for (const line of lines) {
      const trimmedLine = line.trimStart()
      if (trimmedLine.startsWith(SEARCH_COMMAND_PREFIX)) {
        return {
          kind: 'invalid',
          command: 'search',
          code: 'MULTILINE_COMMAND',
          reason: 'Public web search command must be a single line without extra lines',
          guidance: formatPublicWebCommandGuidance(['web_search']),
        }
      }
      if (trimmedLine.startsWith(FETCH_COMMAND_PREFIX)) {
        return {
          kind: 'invalid',
          command: 'fetch',
          code: 'MULTILINE_COMMAND',
          reason: 'Public web fetch command must be a single line without extra lines',
          guidance: formatPublicWebCommandGuidance(['web_fetch']),
        }
      }
    }
    return { kind: 'none' }
  }

  const searchMatch = /^[ \t]*搜索公开网页[：:](.*)$/.exec(rawText)
  if (searchMatch !== null) {
    const checked = normalizePublicWebQuery(searchMatch[1] ?? '')
    if (!checked.ok) {
      return {
        kind: 'invalid',
        command: 'search',
        code: checked.code,
        reason: checked.reason,
        guidance: formatPublicWebCommandGuidance(['web_search']),
      }
    }
    return { kind: 'search', query: checked.query }
  }

  const fetchMatch = /^[ \t]*读取公开网页[：:](.*)$/.exec(rawText)
  if (fetchMatch !== null) {
    const checked = canonicalizePublicWebUrl(fetchMatch[1] ?? '')
    if (!checked.ok) {
      return {
        kind: 'invalid',
        command: 'fetch',
        code: checked.code,
        reason: checked.reason,
        guidance: formatPublicWebCommandGuidance(['web_fetch']),
      }
    }
    return { kind: 'fetch', url: checked.url }
  }

  const trimmed = rawText.trim()
  if (trimmed === SEARCH_COMMAND_PREFIX || trimmed.startsWith(`${SEARCH_COMMAND_PREFIX} `) || trimmed.startsWith(`${SEARCH_COMMAND_PREFIX}\t`)) {
    return {
      kind: 'invalid',
      command: 'search',
      code: 'UNDISCLOSED_ARGUMENTS',
      reason: 'Use "搜索公开网页：<keywords>" with an ASCII or full-width colon',
      guidance: formatPublicWebCommandGuidance(['web_search']),
    }
  }
  if (trimmed === FETCH_COMMAND_PREFIX || trimmed.startsWith(`${FETCH_COMMAND_PREFIX} `) || trimmed.startsWith(`${FETCH_COMMAND_PREFIX}\t`)) {
    return {
      kind: 'invalid',
      command: 'fetch',
      code: 'UNDISCLOSED_ARGUMENTS',
      reason: 'Use "读取公开网页：<https://example.org/page>" with an ASCII or full-width colon',
      guidance: formatPublicWebCommandGuidance(['web_fetch']),
    }
  }

  return { kind: 'none' }
}

/**
 * Host-derived permit binding one authenticated inbound Feishu web command to
 * exact participant, delivery, revision, audience, and permitted literal argument.
 */
export interface PublishedWebTaskPermit {
  readonly taskId: string
  readonly deliveryKey: string
  readonly sessionId: string
  readonly tenantId: string
  readonly projectCode: string
  readonly employeeId: string
  readonly revisionId: string
  readonly generation: number
  readonly audience: 'private' | 'group'
  readonly participantKey: string
  readonly commandKind: 'search' | 'fetch'
  /** Exact normalized literal search query when `commandKind === 'search'`. */
  readonly allowedQuery?: string | undefined
  /** Exact canonical URL when `commandKind === 'fetch'`. */
  readonly allowedUrl?: string | undefined
  /** Whether this task may also fetch canonical URLs returned by its own authorized search results. */
  readonly fetchAllowedFromSearchResults: boolean
  /** Canonical URLs returned by this exact task's authorized `web_search` calls. */
  readonly authorizedSearchResultUrls: Set<string>
  /** Set to true if an in-flight call's capability was revoked before result delivery. */
  revokedDuringExecution: boolean
}

/** Outcome of verifying a proposed web provider argument against a task's permit. */
export type WebPermitVerificationResult =
  | { readonly allowed: true; readonly canonicalArgument: string }
  | {
    readonly allowed: false
    readonly code: 'NO_WEB_PERMIT' | 'MISMATCHED_TOOL_CALL' | 'ARGUMENT_NOT_PERMITTED' | 'INVALID_ARGUMENT'
    readonly reason: string
  }

/**
 * Verify one requested `web_search` query or `web_fetch` URL against the active task's
 * host-derived command permit.
 *
 * @param permit - Permit bound to the initiating task, or undefined for unstructured prompts.
 * @param capability - Capability being invoked (`web_search` or `web_fetch`).
 * @param rawArgument - Literal query (for search) or URL (for fetch).
 * @param allowSearchResultFetch - Live check whether `web_fetch` is still effectively authorized for this task.
 * @returns Allow with canonicalized argument, or structured denial.
 */
export function verifyWebDispatchAgainstPermit(
  permit: PublishedWebTaskPermit | undefined,
  capability: OptionalWebCapability,
  rawArgument: string,
  allowSearchResultFetch: boolean,
): WebPermitVerificationResult {
  if (permit === undefined) {
    return {
      allowed: false,
      code: 'NO_WEB_PERMIT',
      reason: `Unstructured prompts cannot invoke ${capability}. ${formatPublicWebCommandGuidance([capability])}`,
    }
  }
  if (capability === 'web_search') {
    if (permit.commandKind !== 'search' || permit.allowedQuery === undefined) {
      return {
        allowed: false,
        code: 'MISMATCHED_TOOL_CALL',
        reason: 'This task was authorized only for public link reading, not web search',
      }
    }
    const normalized = normalizePublicWebQuery(rawArgument)
    if (!normalized.ok) {
      return { allowed: false, code: 'INVALID_ARGUMENT', reason: normalized.reason }
    }
    if (normalized.query !== permit.allowedQuery) {
      return {
        allowed: false,
        code: 'ARGUMENT_NOT_PERMITTED',
        reason: 'Search query does not match the exact requester-authorized command; send a new command for a different query',
      }
    }
    return { allowed: true, canonicalArgument: normalized.query }
  }

  const canonical = canonicalizePublicWebUrl(rawArgument)
  if (!canonical.ok) {
    return { allowed: false, code: 'INVALID_ARGUMENT', reason: canonical.reason }
  }
  if (permit.commandKind === 'fetch') {
    if (permit.allowedUrl === undefined || canonical.url !== permit.allowedUrl) {
      return {
        allowed: false,
        code: 'ARGUMENT_NOT_PERMITTED',
        reason: 'Fetch URL does not match the exact requester-authorized command; send a new command for a different link',
      }
    }
    return { allowed: true, canonicalArgument: canonical.url }
  }

  if (!permit.fetchAllowedFromSearchResults || !allowSearchResultFetch) {
    return {
      allowed: false,
      code: 'MISMATCHED_TOOL_CALL',
      reason: 'This task is authorized only for web search; public link reading is not enabled',
    }
  }
  if (!permit.authorizedSearchResultUrls.has(canonical.url)) {
    return {
      allowed: false,
      code: 'ARGUMENT_NOT_PERMITTED',
      reason: 'Fetch URL was not returned by this task\'s authorized search results; send an explicit fetch command for other links',
    }
  }
  return { allowed: true, canonicalArgument: canonical.url }
}

/**
 * Record canonical HTTP(S) URLs returned by one authorized `web_search` call onto the same task's permit
 * so `web_fetch` (when also enabled) may retrieve only those exact URLs.
 *
 * @param permit - Active task permit.
 * @param urls - Source URLs returned by the search provider.
 */
export function recordAuthorizedSearchResultUrls(permit: PublishedWebTaskPermit, urls: readonly string[]): void {
  for (const raw of urls) {
    const canonical = canonicalizePublicWebUrl(raw)
    if (canonical.ok) permit.authorizedSearchResultUrls.add(canonical.url)
  }
}
