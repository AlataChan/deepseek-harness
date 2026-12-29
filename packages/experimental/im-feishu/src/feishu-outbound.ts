/**
 * Outbound message dispatch client with sanitization, real message ID mapping,
 * full-body timeout protection, and ambiguous network error handling for Feishu IM.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/feishu-outbound
 */

import { z } from 'zod'
import { sanitizeOutboundText } from './feishu-normalizer.ts'
import { personKey, type IdentifierFamily } from './person-identity.ts'
import type { GroupMembershipObservation } from './group-audience.ts'

/** Error thrown when an outbound send attempt encounters an ambiguous timeout or network failure. */
export class FeishuAmbiguousTimeoutError extends Error {
  /** Delivery disposition; ambiguous acceptance must never be automatically replayed. */
  public readonly status = 'unknown' as const

  constructor(message: string, public readonly originalCause?: unknown) {
    super(`[FeishuOutbound:UNKNOWN_TIMEOUT] ${message}`)
    this.name = 'FeishuAmbiguousTimeoutError'
  }
}

/** Error thrown when an outbound send attempt fails deterministically. */
export class FeishuOutboundError extends Error {
  /** Delivery disposition; ambiguous acceptance must never be automatically replayed. */
  public readonly status = 'failed' as const

  constructor(message: string, public readonly code?: number) {
    super(`[FeishuOutbound:FAILED] ${message}`)
    this.name = 'FeishuOutboundError'
  }
}

/** Injected HTTP fetch function type for 100% keyless testing. */
export type HttpFetchFn = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>

/** Outbound client configuration options. */
export interface FeishuOutboundConfig {
  readonly appId: string
  readonly appSecret: string
  readonly domain?: string | undefined
  readonly timeoutMs?: number | undefined
  readonly fetchFn?: HttpFetchFn | undefined
}

/** Request payload for sending an outbound text message. */
export interface FeishuSendTextRequest {
  readonly chatId: string
  readonly text: string
  readonly replyMessageId?: string
  /** Optional Feishu `uuid` idempotency key (up to 50 ASCII chars). Omitted when not supplied. */
  readonly uuid?: string | undefined
}

/** Response outcome from a successful outbound message send. */
export interface FeishuSendTextResult {
  readonly messageId: string
  readonly status: 'sent'
}

/** Request payload for sending an outbound text message directly to a user open_id. */
export interface FeishuSendOpenIdTextRequest {
  readonly openId: string
  readonly text: string
  /** Optional Feishu `uuid` idempotency key (up to 50 ASCII chars). Omitted when not supplied. */
  readonly uuid?: string | undefined
}

/** Response outcome from a successful outbound message send addressed by user open_id. */
export interface FeishuSendOpenIdTextResult extends FeishuSendTextResult {
  /** Private chat identifier returned by Feishu when available. */
  readonly chatId?: string | undefined
  /** Tenant key returned on the sender envelope when available. */
  readonly tenantKey?: string | undefined
}

/** Non-secret bot metadata returned by `GET /open-apis/bot/v3/info`. */
export interface FeishuBotInfoResult {
  readonly appName?: string | undefined
  readonly openId?: string | undefined
  readonly activateStatus?: number | undefined
}

/** Request parameters for authoritative Feishu group member listing. */
export interface FeishuListChatMembersRequest {
  /** Stage 3 requires an internal group where this authenticated app is the sole bot. */
  readonly requireSoleAppBot?: boolean | undefined
  readonly chatId: string
  readonly memberIdType: IdentifierFamily
  readonly tenantId: string
  readonly maxPages?: number | undefined
  readonly pageSize?: number | undefined
  readonly now?: (() => number) | undefined
}

/** Request parameters for authoritative Feishu 1:1 private DM chat verification. */
export interface FeishuVerifyPrivateDmRequest {
  readonly chatId: string
  readonly tenantId: string
  readonly memberIdType: IdentifierFamily
  readonly expectedMemberId: string
}

/** Result of authoritative Feishu 1:1 private DM chat verification. */
export interface FeishuVerifyPrivateDmResult {
  readonly verified: boolean
  readonly reason?: string | undefined
}

const tokenResponseSchema = z.object({
  code: z.number(),
  msg: z.string(),
  tenant_access_token: z.string().optional(),
  expire: z.number().optional(),
})

const sendMessageResponseSchema = z.object({
  code: z.number(),
  msg: z.string(),
  data: z
    .object({
      message_id: z.string().optional(),
      chat_id: z.string().min(1).optional(),
      sender: z
        .object({
          tenant_key: z.string().min(1).optional(),
        })
        .optional(),
    })
    .optional(),
})

const botInfoResponseSchema = z.object({
  code: z.number(),
  msg: z.string().optional(),
  bot: z
    .object({
      app_name: z.string().min(1).optional(),
      open_id: z.string().min(1).optional(),
      activate_status: z.number().optional(),
    })
    .optional(),
})

const appScopeItemSchema = z.object({
  scope_name: z.string().min(1),
  grant_status: z.union([z.number(), z.string()]).optional(),
  scope_type: z.string().optional(),
})

const appScopesResponseSchema = z.object({
  code: z.number(),
  msg: z.string().optional(),
  data: z
    .object({
      scopes: z.array(appScopeItemSchema).optional(),
    })
    .optional(),
})

const chatMemberItemSchema = z.object({
  member_id_type: z.string().min(1).optional(),
  member_id: z.string().min(1),
  tenant_key: z.string().min(1).optional(),
})

const listChatMembersResponseSchema = z.object({
  code: z.number(),
  msg: z.string(),
  data: z
    .object({
      items: z.array(chatMemberItemSchema).optional(),
      has_more: z.boolean().optional(),
      page_token: z.string().optional(),
      member_total: z.number().int().nonnegative().optional(),
    })
    .optional(),
})

const internalSingleBotChatSchema = z.object({
  code: z.literal(0),
  data: z.object({ bot_count: z.literal('1'), external: z.literal(false), tenant_key: z.string().min(1) }),
})
const p2pChatInfoSchema = z.object({
  code: z.literal(0),
  data: z.object({
    chat_mode: z.string().min(1),
    tenant_key: z.string().min(1).optional(),
  }),
})
const appChatMembershipSchema = z.object({ code: z.literal(0), data: z.object({ is_in_chat: z.literal(true) }) })

/**
 * Outbound client for safely sending messages to Feishu IM.
 *
 * Enforces:
 * 1. Safe text sanitization (removes reasoning tags, credentials, bounds length).
 * 2. Maps real Feishu message IDs returned by the platform.
 * 3. Ambiguous network error handling: if a request times out, aborts, or encounters
 *    a socket reset after dispatch begins, marks status as 'unknown' and never automatically retries.
 * 4. Timeout guards the complete round-trip (headers + response body read).
 * 5. Strict schema validation on wire JSON responses (no unvalidated type assertions).
 */
export class FeishuOutboundClient {
  private readonly appId: string
  private readonly appSecret: string
  private readonly domain: string
  private readonly timeoutMs: number
  private readonly fetch: HttpFetchFn
  private cachedToken: { token: string; expiresAt: number } | null = null

  constructor(config: FeishuOutboundConfig) {
    this.appId = config.appId
    this.appSecret = config.appSecret
    const domain = new URL(config.domain ?? 'https://open.feishu.cn')
    if (domain.protocol !== 'https:' || !['open.feishu.cn', 'open.larksuite.com'].includes(domain.hostname)
      || domain.port || domain.username || domain.password || domain.pathname !== '/' || domain.search || domain.hash) {
      throw new TypeError('Feishu API domain must be an official HTTPS origin')
    }
    this.domain = domain.origin
    this.timeoutMs = config.timeoutMs ?? 10_000
    this.fetch = config.fetchFn ?? fetch
  }

  /**
   * Acquire a valid internal tenant access token, caching until near expiry.
   *
   * @returns Valid tenant_access_token string.
   */
  async getTenantAccessToken(): Promise<string> {
    const now = Date.now()
    if (this.cachedToken && this.cachedToken.expiresAt > now + 60_000) {
      return this.cachedToken.token
    }

    const url = `${this.domain}/open-apis/auth/v3/tenant_access_token/internal`
    const { status, statusText, rawJson } = await this.executeFullRoundTrip(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app_id: this.appId,
        app_secret: this.appSecret,
      }),
    })

    if (status < 200 || status >= 300) {
      throw new FeishuOutboundError(
        `Failed to acquire tenant_access_token: HTTP ${status} ${statusText}`,
        status,
      )
    }

    const parsed = tokenResponseSchema.safeParse(rawJson)
    if (!parsed.success) {
      throw new FeishuOutboundError(
        `Malformed tenant access token response: ${parsed.error.message}`,
      )
    }

    const data = parsed.data
    if (data.code !== 0 || !data.tenant_access_token) {
      throw new FeishuOutboundError(
        `Tenant access token error (code ${data.code}): ${data.msg}`,
        data.code,
      )
    }

    const expireSeconds = data.expire ?? 7200
    this.cachedToken = {
      token: data.tenant_access_token,
      expiresAt: now + expireSeconds * 1000,
    }

    return data.tenant_access_token
  }

  /**
   * Send a sanitized text message or reply to a chat.
   *
   * @param request - Send parameters including chatId and raw text.
   * @returns Sent outcome with real Feishu message ID.
   * @throws FeishuAmbiguousTimeoutError on ambiguous timeout or network failure (status: 'unknown').
   * @throws FeishuOutboundError on deterministic platform rejection (status: 'failed').
   */
  async sendTextMessage(request: FeishuSendTextRequest): Promise<FeishuSendTextResult> {
    const sanitizedText = sanitizeOutboundText(request.text)
    if (sanitizedText.length === 0) {
      throw new FeishuOutboundError('Cannot send empty text message')
    }

    return this.sendMessagePayload(
      request.chatId,
      JSON.stringify({ text: sanitizedText }),
      'text',
      request.replyMessageId,
      request.uuid,
    )
  }

  /**
   * Send a sanitized text message directly to a user by `open_id`, capturing optional
   * `chat_id` and `sender.tenant_key` returned by Feishu for QR onboarding resolution.
   *
   * @param request - Target user `open_id`, message text, and optional idempotency `uuid`.
   * @returns Sent outcome with real message ID and optional `chatId` / `tenantKey`.
   * @throws FeishuAmbiguousTimeoutError on ambiguous timeout or network failure (status: 'unknown').
   * @throws FeishuOutboundError on deterministic platform rejection (status: 'failed').
   */
  async sendTextToOpenId(request: FeishuSendOpenIdTextRequest): Promise<FeishuSendOpenIdTextResult> {
    const cleanOpenId = request.openId.trim()
    if (cleanOpenId.length === 0) {
      throw new FeishuOutboundError('Cannot send text message to empty open_id')
    }
    const sanitizedText = sanitizeOutboundText(request.text)
    if (sanitizedText.length === 0) {
      throw new FeishuOutboundError('Cannot send empty text message')
    }
    return this.sendMessagePayload(
      cleanOpenId,
      JSON.stringify({ text: sanitizedText }),
      'text',
      undefined,
      request.uuid,
      'open_id',
    )
  }

  /**
   * Query `GET /open-apis/bot/v3/info` for the authenticated app's bot name and activation status.
   *
   * @returns Non-secret bot metadata returned by Feishu/Lark.
   */
  async getBotInfo(): Promise<FeishuBotInfoResult> {
    const token = await this.getTenantAccessToken()
    const { status, statusText, rawJson } = await this.executeFullRoundTrip(
      `${this.domain}/open-apis/bot/v3/info`,
      { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
    )
    if (status < 200 || status >= 300) {
      throw new FeishuOutboundError(`Feishu bot info lookup failed: HTTP ${status} ${statusText}`, status)
    }
    const parsed = botInfoResponseSchema.safeParse(rawJson)
    if (!parsed.success) {
      throw new FeishuOutboundError(`Malformed Feishu bot info response: ${parsed.error.message}`)
    }
    if (parsed.data.code !== 0) {
      throw new FeishuOutboundError(
        `Feishu bot info rejected (code ${parsed.data.code}): ${parsed.data.msg ?? 'unknown error'}`,
        parsed.data.code,
      )
    }
    const bot = parsed.data.bot
    return {
      ...(bot?.app_name !== undefined ? { appName: bot.app_name } : {}),
      ...(bot?.open_id !== undefined ? { openId: bot.open_id } : {}),
      ...(bot?.activate_status !== undefined ? { activateStatus: bot.activate_status } : {}),
    }
  }

  /**
   * Query `GET /open-apis/application/v6/scopes` and return granted app-identity (tenant) scope names.
   *
   * @returns Deduplicated list of granted tenant scope names.
   */
  async listGrantedTenantScopes(): Promise<readonly string[]> {
    const token = await this.getTenantAccessToken()
    const { status, statusText, rawJson } = await this.executeFullRoundTrip(
      `${this.domain}/open-apis/application/v6/scopes`,
      { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
    )
    if (status < 200 || status >= 300) {
      throw new FeishuOutboundError(`Feishu app scopes lookup failed: HTTP ${status} ${statusText}`, status)
    }
    const parsed = appScopesResponseSchema.safeParse(rawJson)
    if (!parsed.success) {
      throw new FeishuOutboundError(`Malformed Feishu app scopes response: ${parsed.error.message}`)
    }
    if (parsed.data.code !== 0) {
      throw new FeishuOutboundError(
        `Feishu app scopes rejected (code ${parsed.data.code}): ${parsed.data.msg ?? 'unknown error'}`,
        parsed.data.code,
      )
    }
    const granted = new Set<string>()
    for (const item of parsed.data.data?.scopes ?? []) {
      const isGranted = item.grant_status === 1 || item.grant_status === '1'
      const isTenant = item.scope_type === undefined || item.scope_type === 'tenant'
      if (isGranted && isTenant) {
        granted.add(item.scope_name)
      }
    }
    return [...granted]
  }

  /**
   * Send one interactive card to the bound private chat.
   * @param chatId - Administrator-bound private chat.
   * @param card - Bounded card produced by the owned interaction presenter.
   * @param options - Optional Feishu `uuid` idempotency key (up to 50 chars).
   * @returns Actual accepted message ID; uncertain sends are never automatically replayed.
   */
  sendInteractiveCard(
    chatId: string,
    card: Readonly<Record<string, unknown>>,
    options?: { readonly uuid?: string | undefined },
  ): Promise<FeishuSendTextResult> {
    return this.sendMessagePayload(chatId, JSON.stringify(card), 'interactive', undefined, options?.uuid)
  }

  /**
   * Fetch the complete current human member list of one Feishu group chat across all pages.
   * Any HTTP, network, schema, pagination, or identity-family failure returns `complete: false`.
   * @param request - Target chat, exact identifier family, expected tenant, and pagination ceiling.
   * @returns Authoritative membership observation timestamped by `request.now`.
   */
  async listChatMembers(request: FeishuListChatMembersRequest): Promise<GroupMembershipObservation> {
    const observedAt = new Date((request.now ?? Date.now)()).toISOString()
    const unresolved = (): GroupMembershipObservation => ({ complete: false, members: [], observedAt })
    if (request.chatId.trim() === '' || request.tenantId.trim() === '') return unresolved()
    const maxPages = request.maxPages ?? 50
    const pageSize = request.pageSize ?? 100
    if (!Number.isInteger(maxPages) || maxPages < 1 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      return unresolved()
    }
    try {
      const token = await this.getTenantAccessToken()
      const chatUrl = `${this.domain}/open-apis/im/v1/chats/${encodeURIComponent(request.chatId)}`
      const options = { method: 'GET', headers: { Authorization: `Bearer ${token}` } }
      const members = new Set<string>()
      const seenTokens = new Set<string>()
      let pageToken: string | undefined
      let expectedTotal: number | undefined
      for (let page = 0; page < maxPages; page += 1) {
        const query = new URLSearchParams({
          member_id_type: request.memberIdType,
          page_size: String(pageSize),
        })
        if (pageToken !== undefined) query.set('page_token', pageToken)
        const { status, rawJson } = await this.executeFullRoundTrip(`${chatUrl}/members?${query.toString()}`, options)
        if (status < 200 || status >= 300) return unresolved()
        const parsed = listChatMembersResponseSchema.safeParse(rawJson)
        if (!parsed.success || parsed.data.code !== 0 || parsed.data.data === undefined) return unresolved()
        const data = parsed.data.data
        if (typeof data.has_more !== 'boolean' || data.items === undefined) return unresolved()
        if (data.member_total !== undefined) expectedTotal = data.member_total
        for (const item of data.items) {
          if (item.member_id_type !== undefined && item.member_id_type !== request.memberIdType) return unresolved()
          members.add(personKey({
            provider: 'feishu',
            appId: this.appId,
            tenantId: item.tenant_key ?? request.tenantId,
            family: request.memberIdType,
            value: item.member_id,
          }))
        }
        if (!data.has_more) {
          if (expectedTotal !== undefined && members.size < expectedTotal) return unresolved()
          if (request.requireSoleAppBot) {
            const [chat, membership] = await Promise.all([
              this.executeFullRoundTrip(chatUrl, options),
              this.executeFullRoundTrip(`${chatUrl}/members/is_in_chat`, options),
            ])
            const info = internalSingleBotChatSchema.safeParse(chat.rawJson)
            if (chat.status !== 200 || membership.status !== 200 || !info.success
              || info.data.data.tenant_key !== request.tenantId || !appChatMembershipSchema.safeParse(membership.rawJson).success) {
              return unresolved()
            }
          }
          return { complete: true, members: [...members], observedAt }
        }
        const nextToken = data.page_token?.trim()
        if (nextToken === undefined || nextToken === '' || seenTokens.has(nextToken)) return unresolved()
        seenTokens.add(nextToken)
        pageToken = nextToken
      }
      return unresolved()
    } catch (error) {
      if (!(error instanceof Error)) throw error
      return unresolved()
    }
  }

  /**
   * Verify with Feishu OpenAPI that `chatId` is an actual 1:1 (`chat_mode === 'p2p'`) private chat
   * containing only `expectedMemberId` as its human member in the expected tenant.
   * Fails closed on any group/topic chat, extra member, mismatched member/tenant, or transport error.
   *
   * @param request - Target chat ID, expected tenant, identifier family, and initiating member ID.
   * @returns Verification outcome; `verified: true` only when both chat mode and sole membership match.
   */
  async verifyPrivateDmChat(request: FeishuVerifyPrivateDmRequest): Promise<FeishuVerifyPrivateDmResult> {
    if (request.chatId.trim() === '' || request.tenantId.trim() === '' || request.expectedMemberId.trim() === '') {
      return { verified: false, reason: 'Private DM verification requires non-empty chatId, tenantId, and memberId' }
    }
    try {
      const token = await this.getTenantAccessToken()
      const chatUrl = `${this.domain}/open-apis/im/v1/chats/${encodeURIComponent(request.chatId)}`
      const options = { method: 'GET', headers: { Authorization: `Bearer ${token}` } }
      const query = new URLSearchParams({
        member_id_type: request.memberIdType,
        page_size: '20',
      })
      const [chatResp, membersResp] = await Promise.all([
        this.executeFullRoundTrip(chatUrl, options),
        this.executeFullRoundTrip(`${chatUrl}/members?${query.toString()}`, options),
      ])
      if (chatResp.status < 200 || chatResp.status >= 300) {
        return { verified: false, reason: `Feishu chat info lookup failed with HTTP ${chatResp.status}` }
      }
      const chatInfo = p2pChatInfoSchema.safeParse(chatResp.rawJson)
      if (!chatInfo.success) {
        return { verified: false, reason: 'Feishu chat info payload did not confirm chat_mode' }
      }
      if (chatInfo.data.data.chat_mode !== 'p2p') {
        return { verified: false, reason: `Destination chat is '${chatInfo.data.data.chat_mode}', not a 1:1 p2p DM` }
      }
      if (chatInfo.data.data.tenant_key !== undefined && chatInfo.data.data.tenant_key !== request.tenantId) {
        return { verified: false, reason: 'Destination DM chat belongs to a different tenant' }
      }
      if (membersResp.status < 200 || membersResp.status >= 300) {
        return { verified: false, reason: `Feishu chat members lookup failed with HTTP ${membersResp.status}` }
      }
      const members = listChatMembersResponseSchema.safeParse(membersResp.rawJson)
      if (!members.success || members.data.code !== 0 || members.data.data === undefined) {
        return { verified: false, reason: 'Feishu chat members payload was invalid' }
      }
      const data = members.data.data
      if (data.has_more !== false || !Array.isArray(data.items) || data.items.length !== 1) {
        return { verified: false, reason: 'Destination chat does not have exactly one human member' }
      }
      const sole = data.items[0]
      if (!sole || (sole.member_id_type !== undefined && sole.member_id_type !== request.memberIdType)) {
        return { verified: false, reason: 'Destination DM member identifier family mismatch' }
      }
      if (sole.tenant_key !== undefined && sole.tenant_key !== request.tenantId) {
        return { verified: false, reason: 'Destination DM member tenant mismatch' }
      }
      if (sole.member_id !== request.expectedMemberId) {
        return { verified: false, reason: 'Destination DM sole human member does not match initiating requester' }
      }
      return { verified: true }
    } catch (error) {
      if (!(error instanceof Error)) throw error
      return { verified: false, reason: `Feishu private DM verification failed: ${error.message}` }
    }
  }

  private async sendMessagePayload(
    receiveId: string,
    content: string,
    type: 'text' | 'interactive',
    replyMessageId?: string,
    uuid?: string,
    receiveIdType: 'chat_id' | 'open_id' = 'chat_id',
  ): Promise<FeishuSendOpenIdTextResult> {
    const cleanUuid = uuid === undefined ? undefined : uuid.trim()
    if (cleanUuid !== undefined && (cleanUuid === '' || cleanUuid.length > 50)) {
      throw new FeishuOutboundError('Feishu message uuid must be 1 to 50 non-whitespace characters')
    }
    const token = await this.getTenantAccessToken()
    const url = replyMessageId
      ? `${this.domain}/open-apis/im/v1/messages/${encodeURIComponent(replyMessageId)}/reply`
      : `${this.domain}/open-apis/im/v1/messages?receive_id_type=${receiveIdType}`
    const bodyPayload = {
      msg_type: type,
      content,
      ...(replyMessageId ? {} : { receive_id: receiveId }),
      ...(cleanUuid !== undefined ? { uuid: cleanUuid } : {}),
    }

    const { status, statusText, rawJson } = await this.executeFullRoundTrip(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(bodyPayload),
    })

    if (status >= 500 || status === 408) {
      throw new FeishuAmbiguousTimeoutError('Feishu send acceptance is unknown after an uncertain HTTP response')
    }
    if (status < 200 || status >= 300) {
      throw new FeishuOutboundError(
        `Feishu OpenAPI returned HTTP ${status}: ${statusText}`,
        status,
      )
    }

    const parsed = sendMessageResponseSchema.safeParse(rawJson)
    if (!parsed.success) {
      throw new FeishuAmbiguousTimeoutError('Feishu send acceptance is unknown after a malformed response')
    }

    const data = parsed.data
    if (data.code !== 0) {
      throw new FeishuOutboundError(
        `Feishu send message rejected (code ${data.code}): ${data.msg}`,
        data.code,
      )
    }

    if (!data.data?.message_id) {
      throw new FeishuAmbiguousTimeoutError('Feishu accepted response omitted its message ID')
    }
    return {
      messageId: data.data.message_id,
      status: 'sent',
      ...(data.data.chat_id !== undefined ? { chatId: data.data.chat_id } : {}),
      ...(data.data.sender?.tenant_key !== undefined ? { tenantKey: data.data.sender.tenant_key } : {}),
    }
  }

  /**
   * Download a bounded Feishu message file or image resource with strict Content-Length and streaming byte ceilings.
   *
   * @param request - Message ID, file/image resource key, resource type, and maximum allowed byte size.
   * @returns Raw bounded bytes and observed Content-Type header.
   */
  async downloadMessageResource(request: {
    readonly messageId: string
    readonly resourceKey: string
    readonly resourceType: 'file' | 'image'
    readonly maxBytes: number
  }): Promise<{ readonly bytes: Buffer; readonly contentType: string | null }> {
    const token = await this.getTenantAccessToken()
    const url = `${this.domain}/open-apis/im/v1/messages/${encodeURIComponent(request.messageId)}/resources/${encodeURIComponent(request.resourceKey)}?type=${encodeURIComponent(request.resourceType)}`
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort() }, this.timeoutMs)
    try {
      const response = await this.fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
        redirect: 'error',
      })
      if (response.status < 200 || response.status >= 300) {
        throw new FeishuOutboundError(
          `Failed to download Feishu message resource: HTTP ${response.status} ${response.statusText}`,
          response.status,
        )
      }
      const declaredLen = response.headers.get('content-length')
      if (declaredLen !== null) {
        const parsedLen = Number.parseInt(declaredLen, 10)
        if (Number.isFinite(parsedLen) && parsedLen > request.maxBytes) {
          throw new FeishuOutboundError(
            `Feishu resource Content-Length ${parsedLen} exceeds maximum allowed ${request.maxBytes} bytes`,
            413,
          )
        }
      }
      const chunks: Buffer[] = []
      let total = 0
      if (response.body) {
        const reader = response.body.getReader()
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            total += value.byteLength
            if (total > request.maxBytes) {
              await reader.cancel().catch(() => undefined)
              throw new FeishuOutboundError(
                `Feishu resource stream exceeded maximum allowed ${request.maxBytes} bytes`,
                413,
              )
            }
            chunks.push(Buffer.from(value))
          }
        } finally {
          reader.releaseLock()
        }
      } else {
        const arrayBuf = await response.arrayBuffer()
        if (arrayBuf.byteLength > request.maxBytes) {
          throw new FeishuOutboundError(
            `Feishu resource size ${arrayBuf.byteLength} exceeds maximum allowed ${request.maxBytes} bytes`,
            413,
          )
        }
        chunks.push(Buffer.from(arrayBuf))
      }
      return {
        bytes: Buffer.concat(chunks),
        contentType: response.headers.get('content-type'),
      }
    } catch (error: unknown) {
      if (error instanceof FeishuOutboundError) throw error
      if (error instanceof Error && error.name === 'AbortError') {
        throw new FeishuOutboundError(`Feishu resource download timed out after ${this.timeoutMs}ms`, 408)
      }
      throw new FeishuOutboundError(
        `Feishu resource download failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Execute an HTTP request where the timeout covers the ENTIRE round trip
   * (both header reception and response body consumption).
   *
   * Any network failure, socket reset, or timeout after dispatch starts
   * is classified as ambiguous 'unknown' to prevent dangerous duplicate sends.
   */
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
        redirect: 'error',
      })

      // Crucial: body read is also guarded by the active timeout controller!
      const text = await response.text()
      let rawJson: unknown
      try {
        rawJson = JSON.parse(text)
      } catch (err) {
        if (response.status >= 400 && response.status < 500 && response.status !== 408) {
          throw new FeishuOutboundError(`Feishu API rejected the request with HTTP ${response.status}`, response.status)
        }
        throw new FeishuAmbiguousTimeoutError('Feishu acceptance is unknown after an invalid response body', err)
      }

      return {
        status: response.status,
        statusText: response.statusText,
        rawJson,
      }
    } catch (err: unknown) {
      if (err instanceof FeishuOutboundError || err instanceof FeishuAmbiguousTimeoutError) {
        throw err
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw new FeishuAmbiguousTimeoutError(
          `Outbound dispatch timed out after ${this.timeoutMs}ms; delivery status is UNKNOWN (do not retry)`,
          err,
        )
      }
      // Any socket reset, connection abort, or network drop during or after dispatch
      // is ambiguous on an HTTP POST mutation!
      throw new FeishuAmbiguousTimeoutError(
        'Outbound transport network failure; delivery status is unknown (do not retry)',
        err,
      )
    } finally {
      clearTimeout(timer)
    }
  }
}
