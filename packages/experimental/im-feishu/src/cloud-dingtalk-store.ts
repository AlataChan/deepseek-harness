/**
 * Tenant-owned DingTalk channel onboarding, challenge-bound member identity grants,
 * bound DingTalk group routes, and live admission/tool/delivery authorization store.
 *
 * Persists strictly non-secret DingTalk route metadata, hash-only verification challenges,
 * verified participant grants, and bound group routes in a dedicated SQLite domain
 * (`im_cloud_dingtalk`, schema v1), preserving all legacy Feishu tables and records untouched.
 * Sensitive `clientSecret` values never enter this store or renderer APIs.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/cloud-dingtalk-store
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import { encodeOperatorBindingKey } from './storage.ts'

/** SQLite storage domain name for Phase C DingTalk channel state and grants. */
export const CLOUD_DINGTALK_DOMAIN_NAME = 'im_cloud_dingtalk'

/** Monotonic schema version for `im_cloud_dingtalk`. */
export const CLOUD_DINGTALK_SCHEMA_VERSION = 1

/** Default single-use challenge lifetime in milliseconds (10 minutes). */
export const DEFAULT_DINGTALK_CHALLENGE_TTL_MS = 10 * 60_000

const DINGTALK_MEMBER_CODE_RE = /\b(DING-USER-[A-Z0-9]{8,24})\b/u
const DINGTALK_GROUP_CODE_RE = /\b(DING-GROUP-[A-Z0-9]{8,24})\b/u

/**
 * Extract a single-use DingTalk 1:1 DM member verification challenge code from message text.
 *
 * @param text - Normalized inbound message text.
 * @returns Matched challenge code or undefined.
 */
export function extractDingTalkParticipantChallengeCode(text: string): string | undefined {
  return DINGTALK_MEMBER_CODE_RE.exec(text.trim())?.[1]
}

/**
 * Extract a single-use DingTalk group binding challenge code from message text.
 *
 * @param text - Normalized inbound message text.
 * @returns Matched challenge code or undefined.
 */
export function extractDingTalkGroupChallengeCode(text: string): string | undefined {
  return DINGTALK_GROUP_CODE_RE.exec(text.trim())?.[1]
}

/**
 * Compute the canonical person key for one DingTalk enterprise participant.
 *
 * @param clientId - DingTalk application client ID.
 * @param corpId - DingTalk enterprise corporate ID.
 * @param senderId - DingTalk sender user ID.
 * @returns Stable scoped person key (`dingtalk:<clientId>:<corpId>:<senderId>`).
 */
export function dingTalkPersonKey(clientId: string, corpId: string, senderId: string): string {
  return `dingtalk:${clientId}:${corpId}:${senderId}`
}

/** Validated recipient policy for a bound DingTalk group route. */
export const dingTalkGroupRecipientPolicySchema = z.enum(['dm_only', 'group_reply'])

/** Recipient policy for one bound DingTalk group route. */
export type DingTalkGroupRecipientPolicy = z.infer<typeof dingTalkGroupRecipientPolicySchema>

/** Durable non-secret DingTalk channel configuration stored in `im_cloud_dingtalk`. */
export const cloudDingTalkRouteConfigSchema = z.object({
  id: z.literal('current'),
  tenantId: z.string().min(1),
  organizationName: z.string().min(1),
  clientId: z.string().min(1).max(256),
  corpId: z.string().min(1).max(256),
  enabled: z.boolean(),
  allowGroupOriginalReply: z.boolean().default(false),
  proactiveDeliveryQualified: z.boolean().default(false),
  robotCode: z.string().min(1).max(256).nullable().default(null),
  attachmentsStatus: z.enum(['qualified', 'pending_qualification']).default('pending_qualification'),
  approvalCardsStatus: z.enum(['qualified', 'desktop_fallback_only']).default('desktop_fallback_only'),
  updatedByMemberId: z.string().min(1),
  updatedAt: z.iso.datetime(),
}).strict()

/** Persisted non-secret DingTalk route configuration record. */
export type CloudDingTalkRouteConfig = z.infer<typeof cloudDingTalkRouteConfigSchema>

/** Durable single-use DingTalk 1:1 DM member verification challenge record (hash-only). */
export const dingTalkParticipantChallengeRecordSchema = z.object({
  challengeId: z.uuid(),
  tenantId: z.string().min(1),
  organizationName: z.string().min(1),
  projectCode: z.string().min(1),
  clientId: z.string().min(1),
  corpId: z.string().min(1),
  memberId: z.string().min(1).nullable(),
  label: z.string().min(1).max(128),
  codeHash: z.string().regex(/^[0-9a-f]{64}$/),
  status: z.enum(['pending', 'captured', 'confirmed', 'cancelled', 'expired']),
  expiresAt: z.iso.datetime(),
  capturedSenderId: z.string().min(1).nullable(),
  capturedSenderStaffId: z.string().min(1).nullable(),
  capturedConversationId: z.string().min(1).nullable(),
  capturedEventId: z.string().min(1).nullable(),
  capturedAt: z.iso.datetime().nullable(),
  confirmedAt: z.iso.datetime().nullable(),
  createdByMemberId: z.string().min(1),
  createdAt: z.iso.datetime(),
}).strict()

/** Persisted DingTalk member verification challenge. */
export type DingTalkParticipantChallengeRecord = z.infer<typeof dingTalkParticipantChallengeRecordSchema>

/** Redacted public view of a DingTalk member verification challenge (omits code hash). */
export const redactedDingTalkParticipantChallengeSchema = dingTalkParticipantChallengeRecordSchema.omit({ codeHash: true })

/** Redacted public view of a DingTalk member verification challenge. */
export type RedactedDingTalkParticipantChallenge = z.infer<typeof redactedDingTalkParticipantChallengeSchema>

/** Durable verified DingTalk participant grant bound to exact org, app, enterprise, user, and 1:1 DM conversation. */
export const dingTalkParticipantGrantRecordSchema = z.object({
  grantId: z.uuid(),
  tenantId: z.string().min(1),
  organizationName: z.string().min(1),
  projectCode: z.string().min(1),
  memberId: z.string().min(1).nullable(),
  label: z.string().min(1).max(128),
  clientId: z.string().min(1),
  corpId: z.string().min(1),
  senderId: z.string().min(1),
  senderStaffId: z.string().min(1).nullable(),
  conversationId: z.string().min(1),
  personKey: z.string().min(1),
  bindingKey: z.string().min(1),
  status: z.enum(['active', 'revoked']),
  confirmedByMemberId: z.string().min(1),
  confirmedAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
  revokedByMemberId: z.string().min(1).nullable(),
  revokedReason: z.string().max(256).nullable(),
}).strict()

/** Persisted DingTalk participant access grant. */
export type DingTalkParticipantGrantRecord = z.infer<typeof dingTalkParticipantGrantRecordSchema>

/** Durable single-use DingTalk group binding challenge record (hash-only). */
export const dingTalkGroupChallengeRecordSchema = z.object({
  challengeId: z.uuid(),
  tenantId: z.string().min(1),
  organizationName: z.string().min(1),
  projectCode: z.string().min(1),
  clientId: z.string().min(1),
  corpId: z.string().min(1),
  recipientPolicy: dingTalkGroupRecipientPolicySchema,
  groupReadable: z.boolean(),
  codeHash: z.string().regex(/^[0-9a-f]{64}$/),
  status: z.enum(['pending', 'captured', 'confirmed', 'cancelled', 'expired']),
  expiresAt: z.iso.datetime(),
  capturedConversationId: z.string().min(1).nullable(),
  capturedSenderId: z.string().min(1).nullable(),
  capturedEventId: z.string().min(1).nullable(),
  capturedAt: z.iso.datetime().nullable(),
  confirmedAt: z.iso.datetime().nullable(),
  createdByMemberId: z.string().min(1),
  createdAt: z.iso.datetime(),
}).strict()

/** Persisted DingTalk group binding challenge. */
export type DingTalkGroupChallengeRecord = z.infer<typeof dingTalkGroupChallengeRecordSchema>

/** Redacted public view of a DingTalk group binding challenge (omits code hash). */
export const redactedDingTalkGroupChallengeSchema = dingTalkGroupChallengeRecordSchema.omit({ codeHash: true })

/** Redacted public view of a DingTalk group binding challenge. */
export type RedactedDingTalkGroupChallenge = z.infer<typeof redactedDingTalkGroupChallengeSchema>

/** Durable bound DingTalk group route record. */
export const boundDingTalkGroupRouteSchema = z.object({
  routeId: z.uuid(),
  tenantId: z.string().min(1),
  organizationName: z.string().min(1),
  projectCode: z.string().min(1),
  clientId: z.string().min(1),
  corpId: z.string().min(1),
  conversationId: z.string().min(1),
  recipientPolicy: dingTalkGroupRecipientPolicySchema,
  groupReadable: z.boolean(),
  enabled: z.boolean(),
  confirmedByMemberId: z.string().min(1),
  confirmedAt: z.iso.datetime(),
  disabledAt: z.iso.datetime().nullable(),
  disabledByMemberId: z.string().min(1).nullable(),
}).strict()

/** Persisted bound DingTalk group route. */
export type BoundDingTalkGroupRoute = z.infer<typeof boundDingTalkGroupRouteSchema>

/** Versioned SQLite storage domain specification for `im_cloud_dingtalk`. */
export const cloudDingTalkDomainSpec = defineDomain({
  name: CLOUD_DINGTALK_DOMAIN_NAME,
  version: CLOUD_DINGTALK_SCHEMA_VERSION,
  tables: {
    route_config: domainTable<string, CloudDingTalkRouteConfig>(cloudDingTalkRouteConfigSchema),
    member_challenges: domainTable<string, DingTalkParticipantChallengeRecord>(dingTalkParticipantChallengeRecordSchema),
    participant_grants: domainTable<string, DingTalkParticipantGrantRecord>(dingTalkParticipantGrantRecordSchema),
    group_challenges: domainTable<string, DingTalkGroupChallengeRecord>(dingTalkGroupChallengeRecordSchema),
    group_routes: domainTable<string, BoundDingTalkGroupRoute>(boundDingTalkGroupRouteSchema),
  },
})

/** Input schema for saving non-secret DingTalk route configuration. */
export const configureCloudDingTalkRouteInputSchema = z.object({
  clientId: z.string().trim().min(1).max(256),
  corpId: z.string().trim().min(1).max(256),
  enabled: z.boolean().default(true),
  allowGroupOriginalReply: z.boolean().default(false),
  proactiveDeliveryQualified: z.boolean().default(false),
  robotCode: z.string().trim().min(1).max(256).nullable().optional(),
}).strict()

/** Input for saving non-secret DingTalk route configuration. */
export type ConfigureCloudDingTalkRouteInput = z.input<typeof configureCloudDingTalkRouteInputSchema>

/** Closed error codes raised by {@link CloudDingTalkStore}. */
export type CloudDingTalkErrorCode =
  | 'DINGTALK_NOT_CONFIGURED'
  | 'PROJECT_NOT_AUTHORIZED'
  | 'CHALLENGE_NOT_FOUND'
  | 'CHALLENGE_NOT_CAPTURED'
  | 'CHALLENGE_EXPIRED'
  | 'CHALLENGE_STATE_INVALID'
  | 'GRANT_NOT_FOUND'
  | 'ROUTE_NOT_FOUND'
  | 'GROUP_REPLY_NOT_ENABLED'
  | 'DM_VERIFICATION_REQUIRED'
  | 'INVALID_DINGTALK_INPUT'

/** Typed error with HTTP status raised by {@link CloudDingTalkStore}. */
export class CloudDingTalkError extends Error {
  /**
   * @param code - Closed DingTalk store error code.
   * @param statusCode - HTTP status code for admin TLS responses.
   * @param message - Safe non-secret diagnostic message.
   */
  constructor(
    readonly code: CloudDingTalkErrorCode,
    readonly statusCode: number,
    message: string,
  ) {
    super(message)
    this.name = 'CloudDingTalkError'
  }
}

/** Live authorization verdict for a DingTalk inbound message, tool call, workflow step, or delivery. */
export type DingTalkLiveAccessVerdict =
  | {
    readonly allowed: true
    readonly grant: DingTalkParticipantGrantRecord
    readonly route: BoundDingTalkGroupRoute | null
    readonly requesterDmChatId: string
    readonly recipientPolicy: DingTalkGroupRecipientPolicy | null
    readonly groupReadable: boolean
  }
  | {
    readonly allowed: false
    readonly reason: string
  }

/**
 * Sole-writer store managing non-secret DingTalk route configuration, single-use member/group
 * challenges, verified participant grants, and live authorization evaluation across restarts.
 */
export class CloudDingTalkStore {
  private readonly routeConfig: KvTable<string, CloudDingTalkRouteConfig>
  private readonly memberChallenges: KvTable<string, DingTalkParticipantChallengeRecord>
  private readonly participantGrants: KvTable<string, DingTalkParticipantGrantRecord>
  private readonly groupChallenges: KvTable<string, DingTalkGroupChallengeRecord>
  private readonly groupRoutes: KvTable<string, BoundDingTalkGroupRoute>
  private readonly now: () => Date

  /**
   * @param domain - Open `im_cloud_dingtalk` SQLite storage domain.
   * @param tenantId - Owning DSH tenant ID.
   * @param getOrganizationName - Live reader for the tenant's organization name.
   * @param isProjectAuthorized - Live check confirming project authorization on this tenant.
   * @param options - Optional deterministic clock for tests.
   */
  constructor(
    domain: Domain<typeof cloudDingTalkDomainSpec>,
    private readonly tenantId: string,
    private readonly getOrganizationName: () => string,
    private readonly isProjectAuthorized: (projectCode: string) => boolean,
    options: { readonly now?: (() => Date) | undefined } = {},
  ) {
    this.routeConfig = domain.table('route_config')
    this.memberChallenges = domain.table('member_challenges')
    this.participantGrants = domain.table('participant_grants')
    this.groupChallenges = domain.table('group_challenges')
    this.groupRoutes = domain.table('group_routes')
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Read the current non-secret DingTalk route configuration, or null if not yet configured.
   *
   * @returns Persisted route configuration or `null`.
   */
  getRouteConfig(): CloudDingTalkRouteConfig | null {
    return this.routeConfig.get('current') ?? null
  }

  /**
   * Configure or update non-secret DingTalk route settings.
   * Never accepts or stores `clientSecret`, and keeps attachments pending qualification and
   * approval cards on Desktop fallback unless explicitly qualified in a future phase.
   *
   * @param rawInput - Non-secret route parameters (`clientId`, `corpId`, flags).
   * @param actorMemberId - Authenticated SSH-verified administrator member ID.
   * @returns Persisted route configuration.
   */
  async configureRoute(rawInput: ConfigureCloudDingTalkRouteInput, actorMemberId: string): Promise<CloudDingTalkRouteConfig> {
    const parsed = configureCloudDingTalkRouteInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CloudDingTalkError('INVALID_DINGTALK_INPUT', 400, parsed.error.issues[0]?.message ?? 'Invalid DingTalk route config')
    }
    const existing = this.routeConfig.get('current')
    const nowIso = this.now().toISOString()
    const record: CloudDingTalkRouteConfig = {
      id: 'current',
      tenantId: this.tenantId,
      organizationName: this.getOrganizationName(),
      clientId: parsed.data.clientId,
      corpId: parsed.data.corpId,
      enabled: parsed.data.enabled,
      allowGroupOriginalReply: parsed.data.allowGroupOriginalReply,
      proactiveDeliveryQualified: parsed.data.proactiveDeliveryQualified,
      robotCode: parsed.data.robotCode !== undefined ? parsed.data.robotCode : (existing?.robotCode ?? null),
      attachmentsStatus: 'pending_qualification',
      approvalCardsStatus: 'desktop_fallback_only',
      updatedByMemberId: actorMemberId,
      updatedAt: nowIso,
    }
    await this.routeConfig.put('current', record)
    return record
  }

  /**
   * Begin a single-use, expiring 1:1 DM member verification challenge bound to the configured
   * DingTalk application and enterprise corpId.
   *
   * @param input - Target project, label, optional org memberId, and optional TTL.
   * @param actorMemberId - Authenticated administrator member ID.
   * @returns Redacted challenge record, one-time plaintext verification code, and user instruction.
   */
  async beginMemberChallenge(input: {
    readonly projectCode: string
    readonly label: string
    readonly memberId?: string | undefined
    readonly ttlMs?: number | undefined
  }, actorMemberId: string): Promise<{
    readonly challenge: RedactedDingTalkParticipantChallenge
    readonly verificationCode: string
    readonly instruction: string
  }> {
    const route = this.requireConfiguredRoute()
    if (!this.isProjectAuthorized(input.projectCode)) {
      throw new CloudDingTalkError('PROJECT_NOT_AUTHORIZED', 403, `Project '${input.projectCode}' is not authorized on this tenant`)
    }
    const label = input.label.trim()
    if (!label || label.length > 128) {
      throw new CloudDingTalkError('INVALID_DINGTALK_INPUT', 400, 'Participant label is required')
    }
    const nowMs = this.now().getTime()
    const ttlMs = Math.min(Math.max(input.ttlMs ?? DEFAULT_DINGTALK_CHALLENGE_TTL_MS, 5_000), 900_000)
    const verificationCode = `DING-USER-${randomBytes(6).toString('hex').toUpperCase()}`
    const record: DingTalkParticipantChallengeRecord = {
      challengeId: randomUUID(),
      tenantId: this.tenantId,
      organizationName: this.getOrganizationName(),
      projectCode: input.projectCode,
      clientId: route.clientId,
      corpId: route.corpId,
      memberId: input.memberId?.trim() || null,
      label,
      codeHash: sha256Hex(verificationCode),
      status: 'pending',
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
      capturedSenderId: null,
      capturedSenderStaffId: null,
      capturedConversationId: null,
      capturedEventId: null,
      capturedAt: null,
      confirmedAt: null,
      createdByMemberId: actorMemberId,
      createdAt: new Date(nowMs).toISOString(),
    }
    await this.memberChallenges.put(record.challengeId, record)
    return {
      challenge: redactMemberChallenge(record),
      verificationCode,
      instruction: `请让该成员在钉钉 1 对 1 私聊中向机器人发送口令：${verificationCode}`,
    }
  }

  /**
   * Capture an inbound 1:1 DingTalk DM verification code, binding exact app, corp, sender, and conversation.
   * Strictly rejects group chats, wrong clientId/corpId, and expired or already-used challenges.
   *
   * @param input - Normalized inbound DingTalk event details.
   * @returns Match indicator and captured challenge ID when matched.
   */
  async captureMemberChallenge(input: {
    readonly clientId: string
    readonly corpId: string
    readonly conversationId: string
    readonly chatType: 'p2p' | 'group'
    readonly senderId: string
    readonly senderStaffId?: string | undefined
    readonly text: string
    readonly eventId: string
  }): Promise<{ readonly matched: boolean; readonly challengeId?: string | undefined }> {
    if (input.chatType !== 'p2p') return { matched: false }
    const code = extractDingTalkParticipantChallengeCode(input.text)
    if (code === undefined) return { matched: false }
    const nowMs = this.now().getTime()
    const candidateHash = sha256Hex(code)
    for (const [, challenge] of this.memberChallenges.entries()) {
      if (challenge.status !== 'pending') continue
      if (Date.parse(challenge.expiresAt) <= nowMs) {
        await this.memberChallenges.put(challenge.challengeId, { ...challenge, status: 'expired' })
        continue
      }
      if (challenge.clientId !== input.clientId || challenge.corpId !== input.corpId) continue
      if (!safeHashEquals(challenge.codeHash, candidateHash)) continue
      const captured: DingTalkParticipantChallengeRecord = {
        ...challenge,
        status: 'captured',
        capturedSenderId: input.senderId,
        capturedSenderStaffId: input.senderStaffId ?? null,
        capturedConversationId: input.conversationId,
        capturedEventId: input.eventId,
        capturedAt: new Date(nowMs).toISOString(),
      }
      await this.memberChallenges.put(captured.challengeId, captured)
      return { matched: true, challengeId: captured.challengeId }
    }
    return { matched: false }
  }

  /**
   * Read the redacted live status of one DingTalk member verification challenge.
   *
   * @param challengeId - Challenge UUID.
   * @returns Redacted challenge status.
   */
  async getMemberChallengeStatus(challengeId: string): Promise<RedactedDingTalkParticipantChallenge> {
    const existing = this.memberChallenges.get(challengeId)
    if (!existing) {
      throw new CloudDingTalkError('CHALLENGE_NOT_FOUND', 404, `DingTalk challenge '${challengeId}' was not found`)
    }
    if (existing.status === 'pending' && Date.parse(existing.expiresAt) <= this.now().getTime()) {
      const expired: DingTalkParticipantChallengeRecord = { ...existing, status: 'expired' }
      await this.memberChallenges.put(challengeId, expired)
      return redactMemberChallenge(expired)
    }
    return redactMemberChallenge(existing)
  }

  /**
   * Cancel a pending or captured DingTalk member verification challenge.
   *
   * @param challengeId - Challenge UUID.
   * @returns Updated redacted challenge record.
   */
  async cancelMemberChallenge(challengeId: string): Promise<RedactedDingTalkParticipantChallenge> {
    const existing = this.memberChallenges.get(challengeId)
    if (!existing) {
      throw new CloudDingTalkError('CHALLENGE_NOT_FOUND', 404, `DingTalk challenge '${challengeId}' was not found`)
    }
    if (existing.status === 'confirmed') {
      throw new CloudDingTalkError('CHALLENGE_STATE_INVALID', 409, 'Confirmed DingTalk challenge cannot be cancelled')
    }
    const cancelled: DingTalkParticipantChallengeRecord = { ...existing, status: 'cancelled' }
    await this.memberChallenges.put(challengeId, cancelled)
    return redactMemberChallenge(cancelled)
  }

  /**
   * Confirm a captured DingTalk member verification challenge, persisting an active identity grant
   * bound to exact organization, tenant, project, clientId, corpId, senderId, and 1:1 conversationId.
   *
   * @param challengeId - Captured challenge UUID.
   * @param actorMemberId - Authenticated administrator member ID.
   * @returns Active participant grant and confirmed challenge record.
   */
  async confirmMemberChallenge(challengeId: string, actorMemberId: string): Promise<{
    readonly grant: DingTalkParticipantGrantRecord
    readonly challenge: RedactedDingTalkParticipantChallenge
  }> {
    const existing = this.memberChallenges.get(challengeId)
    if (!existing) {
      throw new CloudDingTalkError('CHALLENGE_NOT_FOUND', 404, `DingTalk challenge '${challengeId}' was not found`)
    }
    const nowMs = this.now().getTime()
    if (Date.parse(existing.expiresAt) <= nowMs && existing.status === 'pending') {
      await this.memberChallenges.put(challengeId, { ...existing, status: 'expired' })
      throw new CloudDingTalkError('CHALLENGE_EXPIRED', 410, 'DingTalk member verification challenge has expired')
    }
    if (
      existing.status !== 'captured'
      || existing.capturedSenderId === null
      || existing.capturedConversationId === null
    ) {
      throw new CloudDingTalkError(
        'CHALLENGE_NOT_CAPTURED',
        409,
        `DingTalk member challenge '${challengeId}' has not captured a verified 1:1 DM reply yet`,
      )
    }
    const nowIso = new Date(nowMs).toISOString()
    const pKey = dingTalkPersonKey(existing.clientId, existing.corpId, existing.capturedSenderId)
    const bKey = encodeOperatorBindingKey(
      'dingtalk',
      existing.clientId,
      existing.corpId,
      existing.capturedConversationId,
      existing.capturedSenderId,
    )
    const grant: DingTalkParticipantGrantRecord = {
      grantId: randomUUID(),
      tenantId: existing.tenantId,
      organizationName: existing.organizationName,
      projectCode: existing.projectCode,
      memberId: existing.memberId,
      label: existing.label,
      clientId: existing.clientId,
      corpId: existing.corpId,
      senderId: existing.capturedSenderId,
      senderStaffId: existing.capturedSenderStaffId,
      conversationId: existing.capturedConversationId,
      personKey: pKey,
      bindingKey: bKey,
      status: 'active',
      confirmedByMemberId: actorMemberId,
      confirmedAt: nowIso,
      revokedAt: null,
      revokedByMemberId: null,
      revokedReason: null,
    }
    const confirmedChallenge: DingTalkParticipantChallengeRecord = {
      ...existing,
      status: 'confirmed',
      confirmedAt: nowIso,
    }
    await this.participantGrants.put(grant.grantId, grant)
    await this.memberChallenges.put(confirmedChallenge.challengeId, confirmedChallenge)
    return {
      grant,
      challenge: redactMemberChallenge(confirmedChallenge),
    }
  }

  /**
   * Revoke an active DingTalk participant grant durably across restarts.
   *
   * @param grantId - Grant UUID.
   * @param actorMemberId - Authenticated administrator member ID.
   * @param reason - Optional revocation reason.
   * @returns Revoked grant record.
   */
  async revokeMemberGrant(grantId: string, actorMemberId: string, reason?: string): Promise<DingTalkParticipantGrantRecord> {
    const existing = this.participantGrants.get(grantId)
    if (!existing) {
      throw new CloudDingTalkError('GRANT_NOT_FOUND', 404, `DingTalk participant grant '${grantId}' was not found`)
    }
    if (existing.status === 'revoked') return existing
    const nowIso = this.now().toISOString()
    const revoked: DingTalkParticipantGrantRecord = {
      ...existing,
      status: 'revoked',
      revokedAt: nowIso,
      revokedByMemberId: actorMemberId,
      revokedReason: reason?.trim() || 'Revoked by administrator',
    }
    await this.participantGrants.put(revoked.grantId, revoked)
    return revoked
  }

  /**
   * Revoke all active DingTalk participant grants linked to `memberId` durably across restarts
   * (used when an organization member is removed so DingTalk DM and scheduled deliveries fail closed).
   *
   * @param memberId - Removed organization member identifier.
   * @param actorMemberId - Authenticated administrator member identifier.
   * @param reason - Optional revocation reason.
   * @returns Revoked DingTalk participant grant records.
   */
  async revokeParticipantGrantsForMember(
    memberId: string,
    actorMemberId: string,
    reason?: string,
  ): Promise<readonly DingTalkParticipantGrantRecord[]> {
    const nowIso = this.now().toISOString()
    const resolvedReason = reason?.trim() || 'member_removed'
    const revokedGrants: DingTalkParticipantGrantRecord[] = []
    for (const [, grant] of this.participantGrants.entries()) {
      if (grant.tenantId !== this.tenantId || grant.memberId !== memberId || grant.status !== 'active') continue
      const revoked: DingTalkParticipantGrantRecord = {
        ...grant,
        status: 'revoked',
        revokedAt: nowIso,
        revokedByMemberId: actorMemberId,
        revokedReason: resolvedReason.slice(0, 256),
      }
      await this.participantGrants.put(revoked.grantId, revoked)
      revokedGrants.push(revoked)
    }
    return revokedGrants
  }

  /**
   * Begin a single-use, expiring DingTalk group binding challenge.
   * Enforces explicit opt-in for `group_reply` (never implicitly widening permissions).
   *
   * @param input - Project, recipientPolicy, groupReadable flag, and optional TTL.
   * @param actorMemberId - Authenticated administrator member ID.
   * @returns Redacted challenge, one-time verification code, and group instruction.
   */
  async beginGroupChallenge(input: {
    readonly projectCode: string
    readonly recipientPolicy?: DingTalkGroupRecipientPolicy | undefined
    readonly groupReadable?: boolean | undefined
    readonly ttlMs?: number | undefined
  }, actorMemberId: string): Promise<{
    readonly challenge: RedactedDingTalkGroupChallenge
    readonly verificationCode: string
    readonly instruction: string
  }> {
    const route = this.requireConfiguredRoute()
    if (!this.isProjectAuthorized(input.projectCode)) {
      throw new CloudDingTalkError('PROJECT_NOT_AUTHORIZED', 403, `Project '${input.projectCode}' is not authorized on this tenant`)
    }
    const policy: DingTalkGroupRecipientPolicy = input.recipientPolicy ?? 'dm_only'
    if (policy === 'group_reply' && !route.allowGroupOriginalReply) {
      throw new CloudDingTalkError(
        'GROUP_REPLY_NOT_ENABLED',
        409,
        'DingTalk group original-reply mode must be explicitly enabled before binding a group_reply route',
      )
    }
    const hasVerifiedDmParticipant = this.listParticipantGrants({
      projectCode: input.projectCode,
      status: 'active',
    }).some(grant => grant.clientId === route.clientId && grant.corpId === route.corpId)
    if (!hasVerifiedDmParticipant) {
      throw new CloudDingTalkError(
        'DM_VERIFICATION_REQUIRED',
        409,
        `At least one DingTalk 1:1 DM participant must be verified for project '${input.projectCode}' before binding a group route`,
      )
    }
    const nowMs = this.now().getTime()
    const ttlMs = Math.min(Math.max(input.ttlMs ?? DEFAULT_DINGTALK_CHALLENGE_TTL_MS, 5_000), 900_000)
    const verificationCode = `DING-GROUP-${randomBytes(6).toString('hex').toUpperCase()}`
    const record: DingTalkGroupChallengeRecord = {
      challengeId: randomUUID(),
      tenantId: this.tenantId,
      organizationName: this.getOrganizationName(),
      projectCode: input.projectCode,
      clientId: route.clientId,
      corpId: route.corpId,
      recipientPolicy: policy,
      groupReadable: input.groupReadable ?? false,
      codeHash: sha256Hex(verificationCode),
      status: 'pending',
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
      capturedConversationId: null,
      capturedSenderId: null,
      capturedEventId: null,
      capturedAt: null,
      confirmedAt: null,
      createdByMemberId: actorMemberId,
      createdAt: new Date(nowMs).toISOString(),
    }
    await this.groupChallenges.put(record.challengeId, record)
    return {
      challenge: redactGroupChallenge(record),
      verificationCode,
      instruction: `请让已通过私聊验证的成员在目标钉钉群中 @机器人 并发送口令：${verificationCode}`,
    }
  }

  /**
   * Capture an inbound DingTalk group binding challenge code sent with an explicit bot @-mention
   * by a sender who already holds an active verified DingTalk participant grant on the same project.
   *
   * @param input - Normalized inbound DingTalk group event details.
   * @returns Match indicator and captured challenge ID when matched.
   */
  async captureGroupChallenge(input: {
    readonly clientId: string
    readonly corpId: string
    readonly conversationId: string
    readonly chatType: 'p2p' | 'group'
    readonly senderId: string
    readonly botMentioned: boolean
    readonly text: string
    readonly eventId: string
  }): Promise<{ readonly matched: boolean; readonly challengeId?: string | undefined }> {
    if (input.chatType !== 'group' || !input.botMentioned) return { matched: false }
    const code = extractDingTalkGroupChallengeCode(input.text)
    if (code === undefined) return { matched: false }
    const nowMs = this.now().getTime()
    const candidateHash = sha256Hex(code)
    for (const [, challenge] of this.groupChallenges.entries()) {
      if (challenge.status !== 'pending') continue
      if (Date.parse(challenge.expiresAt) <= nowMs) {
        await this.groupChallenges.put(challenge.challengeId, { ...challenge, status: 'expired' })
        continue
      }
      if (challenge.clientId !== input.clientId || challenge.corpId !== input.corpId) continue
      if (!safeHashEquals(challenge.codeHash, candidateHash)) continue
      const verifiedSender = this.findActiveParticipantGrant({
        projectCode: challenge.projectCode,
        clientId: input.clientId,
        corpId: input.corpId,
        senderId: input.senderId,
      })
      if (!verifiedSender) continue
      const captured: DingTalkGroupChallengeRecord = {
        ...challenge,
        status: 'captured',
        capturedConversationId: input.conversationId,
        capturedSenderId: input.senderId,
        capturedEventId: input.eventId,
        capturedAt: new Date(nowMs).toISOString(),
      }
      await this.groupChallenges.put(captured.challengeId, captured)
      return { matched: true, challengeId: captured.challengeId }
    }
    return { matched: false }
  }

  /**
   * Read the redacted live status of one DingTalk group binding challenge.
   *
   * @param challengeId - Challenge UUID.
   * @returns Redacted group challenge status.
   */
  async getGroupChallengeStatus(challengeId: string): Promise<RedactedDingTalkGroupChallenge> {
    const existing = this.groupChallenges.get(challengeId)
    if (!existing) {
      throw new CloudDingTalkError('CHALLENGE_NOT_FOUND', 404, `DingTalk group challenge '${challengeId}' was not found`)
    }
    if (existing.status === 'pending' && Date.parse(existing.expiresAt) <= this.now().getTime()) {
      const expired: DingTalkGroupChallengeRecord = { ...existing, status: 'expired' }
      await this.groupChallenges.put(challengeId, expired)
      return redactGroupChallenge(expired)
    }
    return redactGroupChallenge(existing)
  }

  /**
   * Cancel a pending or captured DingTalk group binding challenge.
   *
   * @param challengeId - Challenge UUID.
   * @returns Updated redacted challenge record.
   */
  async cancelGroupChallenge(challengeId: string): Promise<RedactedDingTalkGroupChallenge> {
    const existing = this.groupChallenges.get(challengeId)
    if (!existing) {
      throw new CloudDingTalkError('CHALLENGE_NOT_FOUND', 404, `DingTalk group challenge '${challengeId}' was not found`)
    }
    if (existing.status === 'confirmed') {
      throw new CloudDingTalkError('CHALLENGE_STATE_INVALID', 409, 'Confirmed DingTalk group challenge cannot be cancelled')
    }
    const cancelled: DingTalkGroupChallengeRecord = { ...existing, status: 'cancelled' }
    await this.groupChallenges.put(challengeId, cancelled)
    return redactGroupChallenge(cancelled)
  }

  /**
   * Confirm a captured DingTalk group binding challenge and persist the active group route.
   *
   * @param challengeId - Captured challenge UUID.
   * @param actorMemberId - Authenticated administrator member ID.
   * @returns Bound group route and confirmed challenge record.
   */
  async confirmGroupChallenge(challengeId: string, actorMemberId: string): Promise<{
    readonly route: BoundDingTalkGroupRoute
    readonly challenge: RedactedDingTalkGroupChallenge
  }> {
    const existing = this.groupChallenges.get(challengeId)
    if (!existing) {
      throw new CloudDingTalkError('CHALLENGE_NOT_FOUND', 404, `DingTalk group challenge '${challengeId}' was not found`)
    }
    const config = this.requireConfiguredRoute()
    if (existing.recipientPolicy === 'group_reply' && !config.allowGroupOriginalReply) {
      throw new CloudDingTalkError(
        'GROUP_REPLY_NOT_ENABLED',
        409,
        'DingTalk group original-reply mode is disabled on this tenant',
      )
    }
    if (existing.status !== 'captured' || existing.capturedConversationId === null || existing.capturedSenderId === null) {
      throw new CloudDingTalkError(
        'CHALLENGE_NOT_CAPTURED',
        409,
        `DingTalk group challenge '${challengeId}' has not captured a verified group message yet`,
      )
    }
    const verifiedSender = this.findActiveParticipantGrant({
      projectCode: existing.projectCode,
      clientId: existing.clientId,
      corpId: existing.corpId,
      senderId: existing.capturedSenderId,
    })
    if (!verifiedSender) {
      throw new CloudDingTalkError(
        'DM_VERIFICATION_REQUIRED',
        409,
        `Captured DingTalk sender '${existing.capturedSenderId}' no longer holds an active 1:1 DM verification grant for project '${existing.projectCode}'`,
      )
    }
    const nowIso = this.now().toISOString()
    const route: BoundDingTalkGroupRoute = {
      routeId: randomUUID(),
      tenantId: existing.tenantId,
      organizationName: existing.organizationName,
      projectCode: existing.projectCode,
      clientId: existing.clientId,
      corpId: existing.corpId,
      conversationId: existing.capturedConversationId,
      recipientPolicy: existing.recipientPolicy,
      groupReadable: existing.groupReadable,
      enabled: true,
      confirmedByMemberId: actorMemberId,
      confirmedAt: nowIso,
      disabledAt: null,
      disabledByMemberId: null,
    }
    const confirmedChallenge: DingTalkGroupChallengeRecord = {
      ...existing,
      status: 'confirmed',
      confirmedAt: nowIso,
    }
    await this.groupRoutes.put(route.routeId, route)
    await this.groupChallenges.put(confirmedChallenge.challengeId, confirmedChallenge)
    return {
      route,
      challenge: redactGroupChallenge(confirmedChallenge),
    }
  }

  /**
   * Disable and revoke an active DingTalk group route durably across restarts.
   *
   * @param routeId - Group route UUID.
   * @param actorMemberId - Authenticated administrator member ID.
   * @returns Updated disabled route record.
   */
  async revokeGroupRoute(routeId: string, actorMemberId: string): Promise<BoundDingTalkGroupRoute> {
    const existing = this.groupRoutes.get(routeId)
    if (!existing) {
      throw new CloudDingTalkError('ROUTE_NOT_FOUND', 404, `DingTalk group route '${routeId}' was not found`)
    }
    if (!existing.enabled) return existing
    const nowIso = this.now().toISOString()
    const disabled: BoundDingTalkGroupRoute = {
      ...existing,
      enabled: false,
      disabledAt: nowIso,
      disabledByMemberId: actorMemberId,
    }
    await this.groupRoutes.put(disabled.routeId, disabled)
    return disabled
  }

  /**
   * List all persisted DingTalk participant grants filtered optionally by project or status.
   *
   * @param filter - Optional project code and grant status filter.
   * @returns Matching participant grants ordered newest first.
   */
  listParticipantGrants(filter: {
    readonly projectCode?: string | undefined
    readonly status?: 'active' | 'revoked' | undefined
  } = {}): readonly DingTalkParticipantGrantRecord[] {
    return [...this.participantGrants.entries()]
      .map(([, record]) => record)
      .filter((record) => {
        if (filter.projectCode !== undefined && record.projectCode !== filter.projectCode) return false
        if (filter.status !== undefined && record.status !== filter.status) return false
        return true
      })
      .sort((left, right) => right.confirmedAt.localeCompare(left.confirmedAt))
  }

  /**
   * List all persisted DingTalk group routes filtered optionally by project or enabled state.
   *
   * @param filter - Optional project code and enabled-state filter.
   * @returns Matching bound group routes ordered newest first.
   */
  listGroupRoutes(filter: {
    readonly projectCode?: string | undefined
    readonly enabled?: boolean | undefined
  } = {}): readonly BoundDingTalkGroupRoute[] {
    return [...this.groupRoutes.entries()]
      .map(([, record]) => record)
      .filter((record) => {
        if (filter.projectCode !== undefined && record.projectCode !== filter.projectCode) return false
        if (filter.enabled !== undefined && record.enabled !== filter.enabled) return false
        return true
      })
      .sort((left, right) => right.confirmedAt.localeCompare(left.confirmedAt))
  }

  /**
   * Find an active participant grant by `(projectCode, clientId, corpId, senderId)` and optional exact DM `conversationId`.
   *
   * @param query - Identity and optional conversation scope to match.
   * @returns Active participant grant or `undefined`.
   */
  findActiveParticipantGrant(query: {
    readonly projectCode: string
    readonly clientId: string
    readonly corpId: string
    readonly senderId: string
    readonly conversationId?: string | undefined
  }): DingTalkParticipantGrantRecord | undefined {
    return this.listParticipantGrants({ projectCode: query.projectCode, status: 'active' }).find(grant => (
      grant.clientId === query.clientId
      && grant.corpId === query.corpId
      && grant.senderId === query.senderId
      && (query.conversationId === undefined || grant.conversationId === query.conversationId)
    ))
  }

  /**
   * Find an active participant grant by canonical `personKey`.
   *
   * @param projectCode - Project identifier to scope the lookup.
   * @param personKey - Canonical DingTalk participant key.
   * @returns Active participant grant or `undefined`.
   */
  findActiveGrantByPersonKey(projectCode: string, personKey: string): DingTalkParticipantGrantRecord | undefined {
    return this.listParticipantGrants({ projectCode, status: 'active' }).find(grant => grant.personKey === personKey)
  }

  /**
   * Find an active bound DingTalk group route for `(projectCode, clientId, corpId, conversationId)`.
   *
   * @param query - Project, app, corp, and conversation identifiers.
   * @returns Active bound group route or `undefined`.
   */
  findActiveGroupRoute(query: {
    readonly projectCode: string
    readonly clientId: string
    readonly corpId: string
    readonly conversationId: string
  }): BoundDingTalkGroupRoute | undefined {
    return this.listGroupRoutes({ projectCode: query.projectCode, enabled: true }).find(route => (
      route.clientId === query.clientId
      && route.corpId === query.corpId
      && route.conversationId === query.conversationId
      && route.disabledAt === null
    ))
  }

  /**
   * Evaluate current live DingTalk authorization at admission, tool invocation, workflow step,
   * or outbound delivery. Never expands permissions on group entry and fails closed on wrong
   * enterprise (`corpId`), wrong application (`clientId`), wrong DM `conversationId`, or revocation.
   *
   * @param query - Exact identity tuple, chat type, project, and optional org member check.
   * @returns Live authorization verdict.
   */
  evaluateLiveAccess(query: {
    readonly projectCode: string
    readonly clientId: string
    readonly corpId: string
    readonly conversationId: string
    readonly senderId: string
    readonly chatType: 'p2p' | 'group'
    readonly isOrgMemberActive?: ((memberId: string, projectCode: string) => boolean) | undefined
  }): DingTalkLiveAccessVerdict {
    const config = this.routeConfig.get('current')
    if (!config || !config.enabled) {
      return { allowed: false, reason: 'DingTalk channel route is not enabled on this tenant' }
    }
    if (config.clientId !== query.clientId) {
      return { allowed: false, reason: `DingTalk app clientId '${query.clientId}' does not match configured route` }
    }
    if (config.corpId !== query.corpId) {
      return { allowed: false, reason: `DingTalk enterprise corpId '${query.corpId}' does not match configured route` }
    }

    if (query.chatType === 'p2p') {
      const exactGrant = this.findActiveParticipantGrant({
        projectCode: query.projectCode,
        clientId: query.clientId,
        corpId: query.corpId,
        senderId: query.senderId,
        conversationId: query.conversationId,
      })
      if (!exactGrant) {
        return {
          allowed: false,
          reason: 'No active DingTalk 1:1 participant grant matches this user, app, enterprise, and conversation',
        }
      }
      if (exactGrant.memberId !== null && query.isOrgMemberActive && !query.isOrgMemberActive(exactGrant.memberId, query.projectCode)) {
        return { allowed: false, reason: `Organization member '${exactGrant.memberId}' is no longer active on project '${query.projectCode}'` }
      }
      return {
        allowed: true,
        grant: exactGrant,
        route: null,
        requesterDmChatId: exactGrant.conversationId,
        recipientPolicy: null,
        groupReadable: false,
      }
    }

    const groupRoute = this.findActiveGroupRoute({
      projectCode: query.projectCode,
      clientId: query.clientId,
      corpId: query.corpId,
      conversationId: query.conversationId,
    })
    if (!groupRoute) {
      return { allowed: false, reason: `DingTalk group '${query.conversationId}' is not an active bound group route` }
    }
    if (groupRoute.recipientPolicy === 'group_reply' && !config.allowGroupOriginalReply) {
      return { allowed: false, reason: 'DingTalk group original-reply mode is disabled on this tenant' }
    }
    // No implicit permission expansion on group entry: sender must still hold a verified active grant.
    const senderGrant = this.findActiveParticipantGrant({
      projectCode: query.projectCode,
      clientId: query.clientId,
      corpId: query.corpId,
      senderId: query.senderId,
    })
    if (!senderGrant) {
      return {
        allowed: false,
        reason: 'DingTalk group sender does not hold an active verified participant grant on this project',
      }
    }
    if (senderGrant.memberId !== null && query.isOrgMemberActive && !query.isOrgMemberActive(senderGrant.memberId, query.projectCode)) {
      return { allowed: false, reason: `Organization member '${senderGrant.memberId}' is no longer active on project '${query.projectCode}'` }
    }
    return {
      allowed: true,
      grant: senderGrant,
      route: groupRoute,
      requesterDmChatId: senderGrant.conversationId,
      recipientPolicy: groupRoute.recipientPolicy,
      groupReadable: groupRoute.groupReadable,
    }
  }

  private requireConfiguredRoute(): CloudDingTalkRouteConfig {
    const config = this.routeConfig.get('current')
    if (!config) {
      throw new CloudDingTalkError('DINGTALK_NOT_CONFIGURED', 409, 'DingTalk route configuration has not been saved yet')
    }
    return config
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function safeHashEquals(leftHex: string, rightHex: string): boolean {
  const left = Buffer.from(leftHex, 'hex')
  const right = Buffer.from(rightHex, 'hex')
  return left.length === right.length && timingSafeEqual(left, right)
}

function redactMemberChallenge(record: DingTalkParticipantChallengeRecord): RedactedDingTalkParticipantChallenge {
  const { codeHash: _codeHash, ...rest } = record
  return rest
}

function redactGroupChallenge(record: DingTalkGroupChallengeRecord): RedactedDingTalkGroupChallenge {
  const { codeHash: _codeHash, ...rest } = record
  return rest
}
