/**
 * Outbound message dispatch client for DingTalk IM with SSRF protection,
 * sanitization, and ambiguous timeout handling.
 *
 * @module @deepseek-ai/dsh-experimental-im-dingtalk/dingtalk-outbound
 */

import { z } from 'zod'
import {
  sanitizeDingTalkOutboundText,
  validateSessionWebhookUrl,
} from './dingtalk-normalizer.ts'

/** Error thrown when an outbound send attempt encounters an ambiguous timeout or network failure. */
export class DingTalkAmbiguousTimeoutError extends Error {
  /** Delivery disposition; ambiguous acceptance must never be automatically replayed. */
  public readonly status = 'unknown' as const

  constructor(message: string, public readonly originalCause?: unknown) {
    super(`[DingTalkOutbound:UNKNOWN_TIMEOUT] ${message}`)
    this.name = 'DingTalkAmbiguousTimeoutError'
  }
}

/** Error thrown when an outbound send attempt fails deterministically. */
export class DingTalkOutboundError extends Error {
  /** Delivery disposition; ambiguous acceptance must never be automatically replayed. */
  public readonly status = 'failed' as const

  constructor(message: string, public readonly code?: number) {
    super(`[DingTalkOutbound:FAILED] ${message}`)
    this.name = 'DingTalkOutboundError'
  }
}

/** Injected HTTP fetch function type for 100% keyless testing. */
export type HttpFetchFn = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>

/** Outbound client configuration options. */
export interface DingTalkOutboundConfig {
  readonly timeoutMs?: number | undefined
  readonly fetchFn?: HttpFetchFn | undefined
  readonly allowedWebhookHosts?: string[] | undefined
}

const webhookResponseSchema = z.object({
  errcode: z.number().int(),
  errmsg: z.string().optional(),
})

/**
 * Outbound client for safely replying to DingTalk messages via sessionWebhook.
 *
 * Enforces:
 * 1. SSRF prevention: validates sessionWebhook against approved official HTTPS destinations.
 * 2. Redirect blocking: sets redirect: 'error' to prevent redirect-based SSRF.
 * 3. Text sanitization: removes reasoning transcripts (<think>), redacts keys.
 * 4. Ambiguous timeout handling: network errors or timeouts after dispatch are marked 'unknown'.
 * 5. Full round-trip timeout covering response body consumption.
 */
export class DingTalkOutboundClient {
  private readonly timeoutMs: number
  private readonly fetch: HttpFetchFn
  private readonly allowedWebhookHosts: string[] | undefined

  constructor(config: DingTalkOutboundConfig = {}) {
    this.timeoutMs = config.timeoutMs ?? 10_000
    this.fetch = config.fetchFn ?? fetch
    this.allowedWebhookHosts = config.allowedWebhookHosts
  }

  /**
   * Send a sanitized text reply to a validated sessionWebhook URL.
   *
   * @param webhookUrl - Untrusted sessionWebhook URL from incoming message.
   * @param text - Raw message text to send.
   * @returns Success confirmation.
   * @throws DingTalkAmbiguousTimeoutError on ambiguous timeout/network reset (status: 'unknown').
   * @throws DingTalkOutboundError on deterministic platform rejection or SSRF violation (status: 'failed').
   */
  async sendSessionWebhookReply(
    webhookUrl: string,
    text: string,
  ): Promise<{ status: 'sent' }> {
    // 1. SSRF check: strictly approved HTTPS destinations only
    const validUrl = validateSessionWebhookUrl(webhookUrl, this.allowedWebhookHosts)

    // 2. Sanitize text
    const cleanText = sanitizeDingTalkOutboundText(text)
    if (cleanText.length === 0) {
      throw new DingTalkOutboundError('Cannot send empty text message')
    }

    const payload = {
      msgtype: 'text',
      text: {
        content: cleanText,
      },
    }

    const { status, statusText, rawJson } = await this.executeFullRoundTrip(
      validUrl.toString(),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        // Disallow redirects to prevent open-redirect SSRF
        redirect: 'error',
      },
    )

    if (status >= 500 || status === 408) {
      throw new DingTalkAmbiguousTimeoutError('DingTalk acceptance is unknown after an uncertain HTTP response')
    }
    if (status < 200 || status >= 300) {
      throw new DingTalkOutboundError(
        `DingTalk webhook returned HTTP ${status}: ${statusText}`,
        status,
      )
    }

    const parsed = webhookResponseSchema.safeParse(rawJson)
    if (!parsed.success) {
      throw new DingTalkAmbiguousTimeoutError('DingTalk acceptance is unknown after a malformed response')
    }

    const data = parsed.data
    if (data.errcode !== 0) {
      throw new DingTalkOutboundError(
        `DingTalk webhook rejected message (errcode ${data.errcode}): ${data.errmsg ?? 'unknown'}`,
        data.errcode,
      )
    }

    return { status: 'sent' }
  }

  private async executeFullRoundTrip(
    url: string,
    init: RequestInit,
  ): Promise<{ status: number; statusText: string; rawJson: unknown }> {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort()
    }, this.timeoutMs)

    try {
      const response = await this.fetch(url, {
        ...init,
        signal: controller.signal,
      })

      const text = await response.text()
      let rawJson: unknown
      try {
        rawJson = JSON.parse(text)
      } catch (err) {
        if (response.status >= 400 && response.status < 500 && response.status !== 408) {
          throw new DingTalkOutboundError(`DingTalk rejected the request with HTTP ${response.status}`, response.status)
        }
        throw new DingTalkAmbiguousTimeoutError('DingTalk acceptance is unknown after an invalid response body', err)
      }

      return {
        status: response.status,
        statusText: response.statusText,
        rawJson,
      }
    } catch (err: unknown) {
      if (err instanceof DingTalkOutboundError || err instanceof DingTalkAmbiguousTimeoutError) {
        throw err
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw new DingTalkAmbiguousTimeoutError(
          `Outbound dispatch timed out after ${this.timeoutMs}ms; delivery status is UNKNOWN (do not retry)`,
          err,
        )
      }
      throw new DingTalkAmbiguousTimeoutError(
        'Outbound transport network failure; delivery status is unknown (do not retry)',
        err,
      )
    } finally {
      clearTimeout(timer)
    }
  }
}

/** Configuration for the separately qualified DingTalk proactive outbound API client. */
export interface DingTalkProactiveConfig {
  readonly clientId: string
  readonly clientSecret: string
  readonly robotCode: string
  readonly timeoutMs?: number | undefined
  readonly fetchFn?: HttpFetchFn | undefined
  readonly now?: (() => number) | undefined
}

/** Explicit proactive send result distinguishing platform acceptance from verified recipient receipt. */
export interface DingTalkProactiveSendResult {
  readonly status: 'platform_accepted'
  readonly processQueryKey: string | null
  readonly receiptConfirmed: false
}

const oauthTokenResponseSchema = z.object({
  accessToken: z.string().min(1),
  expireIn: z.coerce.number().int().positive().default(7200),
})

const proactiveSendResponseSchema = z.object({
  processQueryKey: z.string().min(1).optional(),
  invalidStaffIdList: z.array(z.string()).optional(),
  flowControlledStaffIdList: z.array(z.string()).optional(),
})

const DINGTALK_API_ORIGIN = 'https://api.dingtalk.com'

/**
 * Separately qualified DingTalk OpenAPI proactive delivery client (`oToMessages/batchSend` and
 * `groupMessages/send`). Never reuses expiring `sessionWebhook` URLs for delayed or scheduled sends,
 * locks every HTTP call to `https://api.dingtalk.com` with `redirect: 'error'`, and explicitly reports
 * `status: 'platform_accepted'` with `receiptConfirmed: false`.
 */
export class DingTalkProactiveClient {
  private readonly timeoutMs: number
  private readonly fetch: HttpFetchFn
  private readonly now: () => number
  private cachedToken: { readonly token: string; readonly expiresAtMs: number } | undefined

  /**
   * @param config - Qualified DingTalk OAuth2 credentials, robotCode, and optional test fetch seam.
   */
  constructor(private readonly config: DingTalkProactiveConfig) {
    if (!config.clientId.trim() || !config.clientSecret.trim() || !config.robotCode.trim()) {
      throw new DingTalkOutboundError('DingTalk proactive delivery requires non-empty clientId, clientSecret, and robotCode')
    }
    this.timeoutMs = config.timeoutMs ?? 10_000
    this.fetch = config.fetchFn ?? fetch
    this.now = config.now ?? Date.now
  }

  /**
   * Send a proactive 1:1 robot message via DingTalk `oToMessages/batchSend`.
   *
   * @param input - Authorized recipient staff/user IDs and message body.
   * @returns Platform acceptance with optional `processQueryKey` and `receiptConfirmed: false`.
   */
  async sendPrivateMessage(input: {
    readonly userIds: readonly string[]
    readonly text: string
  }): Promise<DingTalkProactiveSendResult> {
    if (input.userIds.length === 0) {
      throw new DingTalkOutboundError('Proactive private DingTalk delivery requires at least one userId')
    }
    const cleanText = sanitizeDingTalkOutboundText(input.text)
    if (cleanText.length === 0) {
      throw new DingTalkOutboundError('Cannot send empty proactive DingTalk message')
    }
    const token = await this.getAccessToken()
    const payload = {
      robotCode: this.config.robotCode,
      userIds: [...input.userIds],
      msgKey: 'sampleText',
      msgParam: JSON.stringify({ content: cleanText }),
    }
    return this.postProactive(`${DINGTALK_API_ORIGIN}/v1.0/robot/oToMessages/batchSend`, token, payload)
  }

  /**
   * Send a proactive group robot message via DingTalk `groupMessages/send`.
   *
   * @param input - Bound DingTalk `openConversationId` and message body.
   * @returns Platform acceptance with optional `processQueryKey` and `receiptConfirmed: false`.
   */
  async sendGroupMessage(input: {
    readonly openConversationId: string
    readonly text: string
  }): Promise<DingTalkProactiveSendResult> {
    if (!input.openConversationId.trim()) {
      throw new DingTalkOutboundError('Proactive group DingTalk delivery requires openConversationId')
    }
    const cleanText = sanitizeDingTalkOutboundText(input.text)
    if (cleanText.length === 0) {
      throw new DingTalkOutboundError('Cannot send empty proactive DingTalk group message')
    }
    const token = await this.getAccessToken()
    const payload = {
      robotCode: this.config.robotCode,
      openConversationId: input.openConversationId,
      msgKey: 'sampleText',
      msgParam: JSON.stringify({ content: cleanText }),
    }
    return this.postProactive(`${DINGTALK_API_ORIGIN}/v1.0/robot/groupMessages/send`, token, payload)
  }

  private async getAccessToken(): Promise<string> {
    const nowMs = this.now()
    if (this.cachedToken !== undefined && this.cachedToken.expiresAtMs - 60_000 > nowMs) {
      return this.cachedToken.token
    }
    const { status, rawJson } = await this.roundTrip(`${DINGTALK_API_ORIGIN}/v1.0/oauth2/accessToken`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        appKey: this.config.clientId,
        appSecret: this.config.clientSecret,
      }),
      redirect: 'error',
    })
    if (status >= 500 || status === 408) {
      throw new DingTalkOutboundError(`DingTalk OAuth token endpoint temporarily unavailable (HTTP ${status})`, status)
    }
    if (status < 200 || status >= 300) {
      throw new DingTalkOutboundError(`DingTalk OAuth token exchange rejected (HTTP ${status})`, status)
    }
    const parsed = oauthTokenResponseSchema.safeParse(rawJson)
    if (!parsed.success) {
      throw new DingTalkOutboundError('DingTalk OAuth token response was invalid')
    }
    this.cachedToken = {
      token: parsed.data.accessToken,
      expiresAtMs: nowMs + parsed.data.expireIn * 1000,
    }
    return parsed.data.accessToken
  }

  private async postProactive(
    url: string,
    token: string,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<DingTalkProactiveSendResult> {
    const { status, statusText, rawJson } = await this.roundTrip(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'x-acs-dingtalk-access-token': token,
      },
      body: JSON.stringify(payload),
      redirect: 'error',
    })
    if (status >= 500 || status === 408) {
      throw new DingTalkAmbiguousTimeoutError('DingTalk proactive acceptance is unknown after an uncertain HTTP response')
    }
    if (status < 200 || status >= 300) {
      throw new DingTalkOutboundError(`DingTalk proactive API rejected message (HTTP ${status}: ${statusText})`, status)
    }
    const parsed = proactiveSendResponseSchema.safeParse(rawJson)
    if (!parsed.success) {
      throw new DingTalkAmbiguousTimeoutError('DingTalk proactive acceptance is unknown after a malformed response')
    }
    if (parsed.data.invalidStaffIdList && parsed.data.invalidStaffIdList.length > 0 && !parsed.data.processQueryKey) {
      throw new DingTalkOutboundError('DingTalk proactive API rejected recipient staff ID(s)')
    }
    return {
      status: 'platform_accepted',
      processQueryKey: parsed.data.processQueryKey ?? null,
      receiptConfirmed: false,
    }
  }

  private async roundTrip(
    url: string,
    init: RequestInit,
  ): Promise<{ status: number; statusText: string; rawJson: unknown }> {
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort() }, this.timeoutMs)
    try {
      const response = await this.fetch(url, { ...init, signal: controller.signal })
      const text = await response.text()
      let rawJson: unknown
      try {
        rawJson = JSON.parse(text)
      } catch (err) {
        if (response.status >= 400 && response.status < 500 && response.status !== 408) {
          throw new DingTalkOutboundError(`DingTalk API rejected request with HTTP ${response.status}`, response.status)
        }
        throw new DingTalkAmbiguousTimeoutError('DingTalk proactive response body was invalid JSON', err)
      }
      return { status: response.status, statusText: response.statusText, rawJson }
    } catch (err: unknown) {
      if (err instanceof DingTalkOutboundError || err instanceof DingTalkAmbiguousTimeoutError) {
        throw err
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw new DingTalkAmbiguousTimeoutError(
          `DingTalk proactive request timed out after ${this.timeoutMs}ms; delivery status is UNKNOWN (do not retry)`,
          err,
        )
      }
      throw new DingTalkAmbiguousTimeoutError(
        'DingTalk proactive transport network failure; delivery status is unknown (do not retry)',
        err,
      )
    } finally {
      clearTimeout(timer)
    }
  }
}
