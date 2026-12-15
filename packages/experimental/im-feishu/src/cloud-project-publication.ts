/**
 * Distinct Phase B project-owner publication service and live enrolled-device read/download
 * authorization coordinator.
 *
 * Separates project-result private-to-group publication completely from SSH-authenticated
 * employee deployment approval:
 * - Task owners submit exact private-to-group release requests (sanitized text digest or exact
 *   immutable artifact version + SHA-256) targeting a bound group route.
 * - Designated managers are resolved from verified Feishu bindings matching the published
 *   revision's approver list and active project authorization — granting zero host admin access
 *   and rejecting undesignated host administrators.
 * - Both Desktop enrolled-device + native broker confirmation and optional Feishu approval cards
 *   consume the same single-use durable record after identical live route, audience, and
 *   readable-source checks.
 * - Pre-dispatch re-evaluation suspends or suppresses delivery if group membership or grants
 *   changed, and uncertain sends require explicit durable reconciliation.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/cloud-project-publication
 */

import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import {
  CloudArtifactStore,
  type ArtifactDownloadChunkResult,
  type CloudArtifactVersionRecord,
  type CloudTaskProgressRecord,
  type PublicArtifactVersionView,
  type PublicTaskAttachmentView,
} from './cloud-artifact-store.ts'
import type {
  AuthenticatedOrgDevice,
  BoundFeishuGroupRoute,
  CloudDeploymentStore,
  DeploymentRevisionRecord,
} from './cloud-deployment-store.ts'
import { sanitizeOutboundText } from './feishu-normalizer.ts'
import { FeishuAmbiguousTimeoutError, FeishuOutboundError } from './feishu-outbound.ts'
import { assessGroupAudience, composeGroupAudience, type GroupMembershipObservation } from './group-audience.ts'
import { identifierFamilies, personKey, type VerifiedPerson } from './person-identity.ts'
import { readSnapshotManifest } from './project-publication.ts'
import type { TextPublicationSendOutcome } from './publication-types.ts'

const SHA256_HEX_RE = /^[0-9a-f]{64}$/

/** SQLite storage domain name for Phase B project-result publications. */
export const CLOUD_PROJECT_PUBLICATIONS_DOMAIN_NAME = 'im_cloud_project_publications'

/** Current schema version for `im_cloud_project_publications`. */
export const CLOUD_PROJECT_PUBLICATIONS_SCHEMA_VERSION = 1

/** Default approval TTL in milliseconds (15 minutes). */
export const DEFAULT_PROJECT_PUBLICATION_TTL_MS = 15 * 60_000

/** Default maximum sanitized UTF-8 summary text bytes for project publications. */
export const DEFAULT_MAX_PROJECT_PUBLICATION_SUMMARY_BYTES = 8192

/** Default maximum age of a group membership observation before failing closed (60 seconds). */
export const DEFAULT_PROJECT_PUBLICATION_AUDIENCE_MAX_AGE_MS = 60_000

/** Lifecycle states for one distinct project-owner publication request. */
export const projectPublicationStateSchema = z.enum([
  'pending_approval',
  'approved_queued',
  'sending',
  'sent',
  'uncertain',
  'suspended',
  'suppressed',
  'rejected',
  'expired',
  'failed',
])

/** Lifecycle state of a project-owner publication request. */
export type ProjectPublicationState = z.infer<typeof projectPublicationStateSchema>

/** Closed denial and error codes for project publication and authorized read operations. */
export const projectPublicationDenialCodeSchema = z.enum([
  'UNAUTHORIZED_MEMBER',
  'MISSING_VERIFIED_FEISHU_BINDING',
  'NOT_TASK_OWNER',
  'NOT_DESIGNATED_MANAGER',
  'TASK_NOT_FOUND',
  'TASK_NOT_COMPLETED',
  'ARTIFACT_NOT_FOUND',
  'ARTIFACT_DIGEST_MISMATCH',
  'SUMMARY_INVALID',
  'DESTINATION_NOT_BOUND',
  'DESTINATION_NOT_GROUP_READABLE',
  'REVISION_REVOKED',
  'REQUESTER_REVOKED',
  'MANAGER_REVOKED',
  'AUDIENCE_UNRESOLVED',
  'AUDIENCE_UNGRANTED_MEMBER',
  'SOURCE_EVIDENCE_MISSING',
  'SOURCE_UNREADABLE',
  'PUBLICATION_NOT_FOUND',
  'PUBLICATION_EXPIRED',
  'BINDING_MISMATCH',
  'INVALID_STATE_TRANSITION',
  'CALLBACK_REPLAYED',
  'APPROVAL_CHANNEL_UNAUTHORIZED',
  'PRIVATE_DELIVERY_UNCONFIRMED',
  'ACCESS_DENIED',
  'SENDER_UNAVAILABLE',
])

/** Closed denial code returned by {@link CloudProjectPublicationService}. */
export type ProjectPublicationDenialCode = z.infer<typeof projectPublicationDenialCodeSchema>

const designatedApproverRefSchema = z.object({
  personKey: z.string().min(1),
  appId: z.string().min(1),
  tenantId: z.string().min(1),
  family: z.enum(identifierFamilies),
  value: z.string().min(1),
  resolvedMemberId: z.string().min(1).nullable(),
}).strict()

const feishuCardRefSchema = z.object({
  chatId: z.string().min(1),
  openMessageId: z.string().min(1),
  publishedAt: z.iso.datetime(),
}).strict()

const settlementRecordSchema = z.object({
  outcome: z.enum(['confirmed_sent', 'confirmed_not_sent_retry', 'confirmed_not_sent_cancel']),
  settledByMemberId: z.string().min(1).nullable(),
  settledByPersonKey: z.string().min(1),
  settledAt: z.iso.datetime(),
  reason: z.string().min(1).max(512),
  platformMessageId: z.string().min(1).nullable(),
}).strict()

/** Durable record for one private-to-group project publication request. */
export const cloudProjectPublicationRecordSchema = z.object({
  publicationId: z.uuid(),
  clientRequestId: z.string().min(1).max(128),
  bindingDigest: z.string().regex(SHA256_HEX_RE),
  idempotencyKey: z.string().min(1).max(50),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  employeeId: z.string().min(1),
  taskId: z.string().min(1),
  deliveryKey: z.string().min(1),
  revisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  sourceSnapshotVersion: z.string().min(1),
  payloadKind: z.enum(['text_summary', 'artifact_version']),
  summaryText: z.string().min(1),
  summarySha256: z.string().regex(SHA256_HEX_RE),
  artifactId: z.uuid().nullable(),
  artifactVersion: z.number().int().positive().nullable(),
  artifactFileName: z.string().min(1).nullable(),
  artifactSha256: z.string().regex(SHA256_HEX_RE).nullable(),
  artifactBytes: z.number().int().nonnegative().nullable(),
  artifactKind: z.enum(['draft', 'report', 'checklist', 'table']).nullable(),
  sourceRefs: z.array(z.string().min(1)).min(1),
  destinationChatId: z.string().min(1),
  destinationRouteId: z.string().min(1),
  destinationAppId: z.string().min(1),
  destinationFeishuTenantId: z.string().min(1),
  requesterMemberId: z.string().min(1).nullable(),
  requesterPersonKey: z.string().min(1),
  designatedApprovers: z.array(designatedApproverRefSchema).min(1),
  state: projectPublicationStateSchema,
  expiresAt: z.iso.datetime(),
  decidedAt: z.iso.datetime().nullable(),
  decidedByMemberId: z.string().min(1).nullable(),
  decidedByPersonKey: z.string().min(1).nullable(),
  decisionSurface: z.enum(['desktop_broker', 'feishu_card']).nullable(),
  decisionReason: z.string().max(512).nullable(),
  feishuCard: feishuCardRefSchema.nullable(),
  sendAttempts: z.number().int().nonnegative(),
  lastAttemptAt: z.iso.datetime().nullable(),
  sentAt: z.iso.datetime().nullable(),
  platformMessageId: z.string().min(1).nullable(),
  denialCode: projectPublicationDenialCodeSchema.nullable(),
  lastError: z.string().max(512).nullable(),
  settlement: settlementRecordSchema.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Durable project publication record. */
export type CloudProjectPublicationRecord = z.infer<typeof cloudProjectPublicationRecordSchema>

const consumedCardCallbackSchema = z.object({
  callbackEventId: z.string().min(1),
  publicationId: z.uuid(),
  consumedAt: z.iso.datetime(),
}).strict()

/** Redacted administrative audit entry for project publication lifecycle actions. */
export const projectPublicationAuditEntrySchema = z.object({
  id: z.string().min(1),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  publicationId: z.string().min(1),
  taskId: z.string().min(1),
  revisionId: z.string().min(1),
  actorMemberId: z.string().min(1).nullable(),
  actorPersonKey: z.string().min(1).nullable(),
  surface: z.enum(['desktop_broker', 'feishu_card', 'cli_request', 'system_dispatch']),
  action: z.enum(['request', 'approve', 'reject', 'dispatch', 'suspend', 'suppress', 'reconcile', 'expire']),
  outcome: z.enum(['allowed', 'denied', 'sent', 'uncertain', 'failed']),
  reasonCode: z.string().min(1).nullable(),
  destinationChatId: z.string().min(1),
  platformMessageId: z.string().min(1).nullable(),
  at: z.iso.datetime(),
}).strict()

/** Redacted audit record (omits summary text, prompts, and credentials). */
export type ProjectPublicationAuditEntry = z.infer<typeof projectPublicationAuditEntrySchema>

/** Versioned storage domain specification for `im_cloud_project_publications`. */
export const cloudProjectPublicationsDomainSpec = defineDomain({
  name: CLOUD_PROJECT_PUBLICATIONS_DOMAIN_NAME,
  version: CLOUD_PROJECT_PUBLICATIONS_SCHEMA_VERSION,
  tables: {
    publications: domainTable<string, CloudProjectPublicationRecord>(cloudProjectPublicationRecordSchema),
    consumed_callbacks: domainTable<string, z.infer<typeof consumedCardCallbackSchema>>(consumedCardCallbackSchema),
    audit_log: domainTable<string, ProjectPublicationAuditEntry>(projectPublicationAuditEntrySchema),
  },
})

/** Outbound group sender callback injected by the tenant runtime / ingress notification bridge. */
export interface ProjectPublicationOutboundSender {
  sendApprovedPublication(input: {
    readonly publicationId: string
    readonly idempotencyKey: string
    readonly appId: string
    readonly feishuTenantId: string
    readonly destinationChatId: string
    readonly text: string
    readonly summarySha256: string
    readonly taskId: string
    readonly revisionId: string
    readonly artifactId: string | null
    readonly artifactVersion: number | null
    readonly artifactSha256: string | null
  }): Promise<TextPublicationSendOutcome>
}

/** Optional live group membership observation reader scoped to `(appId, feishuTenantId, chatId)`. */
export interface GroupAudienceObservationReader {
  getGroupObservation(input: {
    readonly appId: string
    readonly feishuTenantId: string
    readonly chatId: string
  }): GroupMembershipObservation | undefined
}

/** Optional verified private DM ownership checker used by the Feishu card confirmation surface. */
export interface ManagerPrivateDmVerifier {
  verifyPrivateDm(input: {
    readonly person: VerifiedPerson
    readonly chatId: string
  }): boolean
}

/** Configuration bounds for {@link CloudProjectPublicationService}. */
export interface CloudProjectPublicationOptions {
  readonly approvalTtlMs?: number | undefined
  readonly maxSummaryBytes?: number | undefined
  readonly audienceMaxAgeMs?: number | undefined
  readonly now?: (() => Date) | undefined
}

/** Typed failure thrown by {@link CloudProjectPublicationService}. */
export class CloudProjectPublicationError extends Error {
  /**
   * @param code - Closed denial code.
   * @param statusCode - Suggested HTTP status code (`400`, `403`, `404`, `409`).
   * @param message - Safe diagnostic explanation.
   * @param record - Optional durable publication record reflecting updated state.
   */
  constructor(
    readonly code: ProjectPublicationDenialCode,
    readonly statusCode: number,
    message: string,
    readonly record?: CloudProjectPublicationRecord,
  ) {
    super(message)
    this.name = 'CloudProjectPublicationError'
  }
}

/** Authorized view of one cloud task returned to an enrolled device. */
export interface AuthorizedCloudTaskView {
  readonly taskId: string
  readonly deliveryKey: string
  readonly tenantId: string
  readonly projectCode: string
  readonly employeeId: string
  readonly revisionId: string
  readonly generation: number
  readonly snapshotVersion: string
  readonly title: string
  readonly originAudience: 'private' | 'group'
  readonly boundGroupChatId: string | null
  readonly recipientPolicy: CloudTaskProgressRecord['recipientPolicy']
  readonly executionStatus: CloudTaskProgressRecord['executionStatus']
  readonly deliveryStatus: CloudTaskProgressRecord['deliveryStatus']
  readonly deliveryMessageId: string | null
  readonly deliveryDestination: string | null
  readonly resultText: string | null
  readonly resultSha256: string | null
  readonly sourceRefs: readonly string[]
  readonly hasPrivateAttachments: boolean
  readonly accessMode: 'owner_private' | 'approved_group'
  readonly attachments: readonly PublicTaskAttachmentView[]
  readonly artifacts: readonly PublicArtifactVersionView[]
  readonly createdAt: string
  readonly updatedAt: string
  readonly completedAt: string | null
}

/** Request payload for submitting a private-to-group project publication request. */
export interface SubmitProjectPublicationInput {
  readonly clientRequestId: string
  readonly taskId: string
  readonly destinationChatId: string
  readonly payloadKind: 'text_summary' | 'artifact_version'
  readonly summaryText?: string | undefined
  readonly artifactId?: string | undefined
  readonly artifactVersion?: number | undefined
}

/** Request payload for a designated manager approving or rejecting via enrolled device + native broker. */
export interface DecideProjectPublicationInput {
  readonly publicationId: string
  readonly decision: 'approve' | 'reject'
  readonly expectedTaskId: string
  readonly expectedRevisionId: string
  readonly expectedDestinationChatId: string
  readonly expectedBindingDigest: string
  readonly expectedSummarySha256?: string | undefined
  readonly expectedArtifactId?: string | null | undefined
  readonly expectedArtifactVersion?: number | null | undefined
  readonly expectedArtifactSha256?: string | null | undefined
  readonly reason?: string | undefined
  readonly autoDispatch?: boolean | undefined
}

/** Input for an authenticated Feishu interactive card confirmation callback. */
export interface FeishuCardProjectPublicationDecisionInput {
  readonly callbackEventId: string
  readonly publicationId: string
  readonly decision: 'approve' | 'reject'
  readonly actor: VerifiedPerson
  readonly chatId: string
  readonly chatKind: 'dm' | 'group'
  readonly openMessageId: string
  readonly expectedTaskId: string
  readonly expectedRevisionId: string
  readonly expectedDestinationChatId: string
  readonly expectedBindingDigest: string
  readonly reason?: string | undefined
  readonly autoDispatch?: boolean | undefined
}

/** Input for reconciling an uncertain delivery or re-checking a suspended publication. */
export interface ReconcileProjectPublicationInput {
  readonly publicationId: string
  readonly outcome: 'confirmed_sent' | 'confirmed_not_sent_retry' | 'confirmed_not_sent_cancel'
  readonly reason: string
  readonly platformMessageId?: string | null | undefined
  readonly expectedTaskId?: string | undefined
  readonly expectedRevisionId?: string | undefined
  readonly expectedDestinationChatId?: string | undefined
  readonly expectedBindingDigest?: string | undefined
  readonly expectedSummarySha256?: string | undefined
  readonly expectedArtifactId?: string | null | undefined
  readonly expectedArtifactVersion?: number | null | undefined
  readonly expectedArtifactSha256?: string | null | undefined
}

/**
 * Derive the canonical cryptographic binding digest pinning a project publication request
 * to exact task, revision, snapshot, destination, payload, and source references.
 *
 * @param fields - Immutable binding components.
 * @returns 64-character lowercase SHA-256 hex digest.
 */
export function computeProjectPublicationBindingDigest(fields: {
  readonly tenantId: string
  readonly projectCode: string
  readonly taskId: string
  readonly revisionId: string
  readonly sourceSnapshotVersion: string
  readonly destinationChatId: string
  readonly payloadKind: 'text_summary' | 'artifact_version'
  readonly summarySha256: string
  readonly artifactId: string | null
  readonly artifactVersion: number | null
  readonly artifactSha256: string | null
  readonly sourceRefs: readonly string[]
}): string {
  const canonical = JSON.stringify([
    'octopus-project-pub-v1',
    fields.tenantId,
    fields.projectCode,
    fields.taskId,
    fields.revisionId,
    fields.sourceSnapshotVersion,
    fields.destinationChatId,
    fields.payloadKind,
    fields.summarySha256,
    fields.artifactId,
    fields.artifactVersion,
    fields.artifactSha256,
    [...fields.sourceRefs],
  ])
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

function derivePublicationIdempotencyKey(bindingDigest: string): string {
  return `ppub-${bindingDigest.slice(0, 40)}`
}

function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function matchesPerson(a: VerifiedPerson, b: VerifiedPerson): boolean {
  return a.appId === b.appId
    && a.tenantId === b.tenantId
    && a.family === b.family
    && a.value === b.value
}

function normalizeSendError(error: unknown): TextPublicationSendOutcome {
  if (error instanceof FeishuAmbiguousTimeoutError) {
    return { kind: 'uncertain', error: error.message }
  }
  if (error instanceof FeishuOutboundError) {
    return { kind: 'definite_failure', retryable: error.code === 429, error: error.message, code: error.code }
  }
  return {
    kind: 'uncertain',
    error: `Unexpected outbound error; delivery status is uncertain: ${error instanceof Error ? error.message : String(error)}`,
  }
}

/**
 * Distinct project-owner publication and enrolled-device progress/artifact authorization service.
 */
export class CloudProjectPublicationService {
  private readonly publicationsTable: KvTable<string, CloudProjectPublicationRecord>
  private readonly consumedCallbacksTable: KvTable<string, z.infer<typeof consumedCardCallbackSchema>>
  private readonly auditLogTable: KvTable<string, ProjectPublicationAuditEntry>
  private readonly approvalTtlMs: number
  private readonly maxSummaryBytes: number
  private readonly audienceMaxAgeMs: number
  private readonly now: () => Date
  private readonly observations = new Map<string, GroupMembershipObservation>()
  private sender: ProjectPublicationOutboundSender | undefined
  private dmVerifier: ManagerPrivateDmVerifier | undefined
  private serialTail: Promise<unknown> = Promise.resolve()

  /**
   * @param domain - Open `im_cloud_project_publications` storage domain.
   * @param deploymentStore - Cloud deployment & organization membership authority.
   * @param artifactStore - Immutable artifact and task progress store.
   * @param audienceReader - Optional live group membership observation reader.
   * @param options - Validated TTL, summary size, and audience freshness settings.
   */
  constructor(
    domain: Domain<typeof cloudProjectPublicationsDomainSpec>,
    private readonly deploymentStore: CloudDeploymentStore,
    private readonly artifactStore: CloudArtifactStore,
    private readonly audienceReader?: GroupAudienceObservationReader,
    options: CloudProjectPublicationOptions = {},
  ) {
    this.publicationsTable = domain.table('publications')
    this.consumedCallbacksTable = domain.table('consumed_callbacks')
    this.auditLogTable = domain.table('audit_log')
    this.approvalTtlMs = options.approvalTtlMs ?? DEFAULT_PROJECT_PUBLICATION_TTL_MS
    this.maxSummaryBytes = options.maxSummaryBytes ?? DEFAULT_MAX_PROJECT_PUBLICATION_SUMMARY_BYTES
    this.audienceMaxAgeMs = options.audienceMaxAgeMs ?? DEFAULT_PROJECT_PUBLICATION_AUDIENCE_MAX_AGE_MS
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Attach or replace the outbound group sender used when dispatching approved project publications.
   *
   * @param sender - Outbound sender returning exact `platformMessageId`, deterministic failure, or uncertain outcome.
   */
  attachOutboundSender(sender: ProjectPublicationOutboundSender | undefined): void {
    this.sender = sender
  }

  /**
   * Attach an optional verified private DM ownership checker for the Feishu card confirmation surface.
   *
   * @param verifier - Verifier confirming a chat ID is the designated manager's active private DM.
   */
  attachManagerDmVerifier(verifier: ManagerPrivateDmVerifier | undefined): void {
    this.dmVerifier = verifier
  }

  /**
   * Store a fresh authoritative Feishu group membership observation scoped to `(appId, feishuTenantId, chatId)`.
   *
   * @param input - App ID, Feishu tenant ID, group chat ID, and authoritative observation from ingress.
   */
  recordGroupObservation(input: {
    readonly appId: string
    readonly feishuTenantId: string
    readonly chatId: string
    readonly observation: GroupMembershipObservation
  }): void {
    const key = `${input.appId}\0${input.feishuTenantId}\0${input.chatId}`
    this.observations.set(key, input.observation)
  }

  /**
   * Clear a cached group observation (for example, when a route is disabled or released).
   *
   * @param appId - Feishu App ID.
   * @param feishuTenantId - Feishu tenant key.
   * @param chatId - Bound group chat ID.
   */
  clearGroupObservation(appId: string, feishuTenantId: string, chatId: string): void {
    this.observations.delete(`${appId}\0${feishuTenantId}\0${chatId}`)
  }

  private getScopedObservation(appId: string, feishuTenantId: string, chatId: string): GroupMembershipObservation | undefined {
    const fromReader = this.audienceReader?.getGroupObservation({ appId, feishuTenantId, chatId })
    const fromLocal = this.observations.get(`${appId}\0${feishuTenantId}\0${chatId}`)
    if (fromReader && fromLocal) {
      return Date.parse(fromReader.observedAt) >= Date.parse(fromLocal.observedAt) ? fromReader : fromLocal
    }
    return fromReader ?? fromLocal
  }

  /**
   * Resolve an active enrolled member's verified, non-revoked Feishu identities for a project.
   * Fails closed if the member is removed, lacks project access, or has a revoked Feishu binding.
   *
   * @param device - Authenticated enrolled organization device.
   * @param projectCode - Target project code.
   * @returns Verified active Feishu person identities owned by `device.memberId`.
   */
  resolveVerifiedFeishuPersonsForMember(
    device: AuthenticatedOrgDevice,
    projectCode: string,
  ): readonly VerifiedPerson[] {
    if (!device.authorizedProjects.includes(projectCode)) return []
    const member = this.deploymentStore.getOrgMember(device.memberId)
    if (!member || member.status !== 'active' || !member.authorizedProjects.includes(projectCode)) {
      return []
    }
    const found: VerifiedPerson[] = []
    const seen = new Set<string>()
    const pushIfActive = (person: VerifiedPerson) => {
      if (this.deploymentStore.hasRevokedParticipantGrant(projectCode, {
        provider: person.provider,
        appId: person.appId,
        tenantId: person.tenantId,
        senderId: person.value,
        senderFamily: person.family,
      })) {
        return
      }
      const key = personKey(person)
      if (!seen.has(key)) {
        seen.add(key)
        found.push(person)
      }
    }
    if (member.feishuPerson) {
      pushIfActive(member.feishuPerson)
    }
    for (const grant of this.deploymentStore.listFeishuParticipantGrants({ projectCode, status: 'active' })) {
      if (grant.memberId === device.memberId || (member.feishuPerson && matchesPerson(grant.person, member.feishuPerson))) {
        pushIfActive(grant.person)
      }
    }
    return found
  }

  private resolveDesignatedApproversForRevision(
    revision: DeploymentRevisionRecord,
    route: BoundFeishuGroupRoute,
  ): readonly {
    readonly person: VerifiedPerson
    readonly personKey: string
    readonly resolvedMemberId: string | null
  }[] {
    const rawApprovers: readonly VerifiedPerson[] = revision.manifest !== null
      ? revision.manifest.desiredAudience.approvers
      : route.approvers
    const members = this.deploymentStore.listActiveOrgMembers()
    const grants = this.deploymentStore.listFeishuParticipantGrants({ projectCode: revision.projectCode, status: 'active' })
    const out: Array<{ readonly person: VerifiedPerson; readonly personKey: string; readonly resolvedMemberId: string | null }> = []
    const seen = new Set<string>()

    for (const approver of rawApprovers) {
      if (approver.appId !== route.appId || approver.tenantId !== route.feishuTenantId) continue
      const key = personKey(approver)
      if (seen.has(key)) continue
      seen.add(key)
      let resolvedMemberId: string | null = null
      const matchingGrant = grants.find(g => matchesPerson(g.person, approver) && g.memberId !== null)
      if (matchingGrant?.memberId) {
        const linked = members.find(m => m.memberId === matchingGrant.memberId && m.authorizedProjects.includes(revision.projectCode))
        if (linked) resolvedMemberId = linked.memberId
      }
      if (resolvedMemberId === null) {
        const linked = members.find(
          m => m.authorizedProjects.includes(revision.projectCode)
            && m.feishuPerson !== null
            && m.feishuPerson !== undefined
            && matchesPerson(m.feishuPerson, approver),
        )
        if (linked) resolvedMemberId = linked.memberId
      }
      out.push({ person: approver, personKey: key, resolvedMemberId })
    }
    return out
  }

  private isMemberDesignatedManagerFor(
    device: AuthenticatedOrgDevice,
    projectCode: string,
    revision: DeploymentRevisionRecord,
    route: BoundFeishuGroupRoute,
  ):
    | { readonly ok: true; readonly person: VerifiedPerson; readonly personKey: string }
    | { readonly ok: false; readonly code: ProjectPublicationDenialCode; readonly reason: string } {
    const member = this.deploymentStore.getOrgMember(device.memberId)
    if (!member || member.status !== 'active' || !member.authorizedProjects.includes(projectCode)) {
      return { ok: false, code: 'UNAUTHORIZED_MEMBER', reason: 'Caller is not an active authorized member of this project' }
    }
    const verifiedPersons = this.resolveVerifiedFeishuPersonsForMember(device, projectCode)
    if (verifiedPersons.length === 0) {
      return {
        ok: false,
        code: 'MISSING_VERIFIED_FEISHU_BINDING',
        reason: 'Caller does not have an active verified Feishu identity binding for this project',
      }
    }
    const approvers = this.resolveDesignatedApproversForRevision(revision, route)
    for (const person of verifiedPersons) {
      const matched = approvers.find(candidate => matchesPerson(candidate.person, person))
      if (matched) {
        return { ok: true, person, personKey: matched.personKey }
      }
    }
    return {
      ok: false,
      code: 'NOT_DESIGNATED_MANAGER',
      reason: 'Caller is not a designated Feishu approver for this published revision and bound group',
    }
  }

  private effectiveGroupGrantKeys(
    revision: DeploymentRevisionRecord,
    route: BoundFeishuGroupRoute,
  ): readonly string[] {
    const keys = new Set<string>()
    const manifestAudience = revision.manifest?.desiredAudience
    const publishedAllowlist = manifestAudience
      ? [...manifestAudience.readers, ...manifestAudience.approvers]
      : [...route.approvers]
    for (const person of publishedAllowlist) {
      if (this.deploymentStore.hasRevokedParticipantGrant(revision.projectCode, {
        provider: person.provider,
        appId: person.appId,
        tenantId: person.tenantId,
        senderId: person.value,
        senderFamily: person.family,
      })) continue
      keys.add(personKey(person))
    }
    for (const grant of this.deploymentStore.listFeishuParticipantGrants({ projectCode: revision.projectCode, status: 'active' })) {
      keys.add(personKey(grant.person))
    }
    for (const member of this.deploymentStore.listActiveOrgMembers()) {
      if (!member.authorizedProjects.includes(revision.projectCode) || !member.feishuPerson) continue
      if (this.deploymentStore.hasRevokedParticipantGrant(revision.projectCode, {
        provider: member.feishuPerson.provider,
        appId: member.feishuPerson.appId,
        tenantId: member.feishuPerson.tenantId,
        senderId: member.feishuPerson.value,
        senderFamily: member.feishuPerson.family,
      })) continue
      keys.add(personKey(member.feishuPerson))
    }
    return [...keys]
  }

  private async evaluateGroupExposureChecks(input: {
    readonly projectCode: string
    readonly revisionId: string
    readonly destinationChatId: string
    readonly sourceRefs: readonly string[]
    readonly hasPrivateAttachments: boolean
  }): Promise<
    | {
      readonly ok: true
      readonly revision: DeploymentRevisionRecord
      readonly route: BoundFeishuGroupRoute
      readonly observation: GroupMembershipObservation
      readonly grantKeys: readonly string[]
    }
    | { readonly ok: false; readonly code: ProjectPublicationDenialCode; readonly reason: string }
  > {
    const revision = this.deploymentStore.getRevision(input.revisionId)
    if (!revision || revision.projectCode !== input.projectCode) {
      return { ok: false, code: 'REVISION_REVOKED', reason: `Revision '${input.revisionId}' was not found for project '${input.projectCode}'` }
    }
    if (revision.status === 'failed') {
      return { ok: false, code: 'REVISION_REVOKED', reason: `Revision '${input.revisionId}' is no longer active` }
    }
    const activeRev = this.deploymentStore.currentActiveRevision()
    if (activeRev.status === 'failed') {
      return { ok: false, code: 'REVISION_REVOKED', reason: 'Active tenant revision is unavailable' }
    }

    const route = this.deploymentStore.listBoundGroupRoutes().find(
      candidate => candidate.chatId === input.destinationChatId
        && candidate.projectCode === input.projectCode
        && candidate.enabled
        && candidate.disabledAt === null,
    )
    if (!route) {
      return {
        ok: false,
        code: 'DESTINATION_NOT_BOUND',
        reason: `Destination group '${input.destinationChatId}' is not an active bound route for project '${input.projectCode}'`,
      }
    }
    if (!route.groupReadable) {
      return {
        ok: false,
        code: 'DESTINATION_NOT_GROUP_READABLE',
        reason: `Bound group '${input.destinationChatId}' is not approved for group-readable project material`,
      }
    }

    // Readable-source evidence check: fail closed when missing, private-attachment-tainted, or outside groupReadableFiles.
    if (input.hasPrivateAttachments || input.sourceRefs.some(ref => ref.startsWith('attachment:'))) {
      return {
        ok: false,
        code: 'SOURCE_UNREADABLE',
        reason: 'Output cites private inbound attachments that cannot be exposed to the destination group',
      }
    }
    if (input.sourceRefs.length === 0) {
      return {
        ok: false,
        code: 'SOURCE_EVIDENCE_MISSING',
        reason: 'Group exposure is held because verified readable-source evidence is missing',
      }
    }
    if (!revision.snapshotPath) {
      return {
        ok: false,
        code: 'SOURCE_EVIDENCE_MISSING',
        reason: 'Pinned snapshot path is missing; readable-source evidence cannot be verified',
      }
    }
    const manifest = await readSnapshotManifest(revision.snapshotPath)
    if (!manifest || !manifest.groupReadable) {
      return {
        ok: false,
        code: 'SOURCE_UNREADABLE',
        reason: 'Pinned snapshot is not approved for group reading',
      }
    }
    const allowedGroupFiles = new Set<string>(
      manifest.groupReadableFiles !== undefined
        ? manifest.groupReadableFiles
        : (revision.manifest?.files.filter(f => f.groupReadable).map(f => f.relativePath) ?? []),
    )
    const unreadable = input.sourceRefs.filter(ref => !allowedGroupFiles.has(ref))
    if (unreadable.length > 0) {
      return {
        ok: false,
        code: 'SOURCE_UNREADABLE',
        reason: `Destination group members cannot read cited source(s): ${unreadable.join(', ')}`,
      }
    }

    // Complete fresh group membership check scoped strictly to (appId, feishuTenantId, chatId).
    const scopedFeishuTenantId = route.feishuTenantId ?? route.tenantId
    const observation = this.getScopedObservation(route.appId, scopedFeishuTenantId, route.chatId)
    if (!observation) {
      return {
        ok: false,
        code: 'AUDIENCE_UNRESOLVED',
        reason: 'Group membership observation is unavailable for this bound group route',
      }
    }
    const grantKeys = this.effectiveGroupGrantKeys(revision, route)
    const access = assessGroupAudience(
      composeGroupAudience(observation, true),
      grantKeys,
      this.now().getTime(),
      this.audienceMaxAgeMs,
    )
    if (!access.ok) {
      const code: ProjectPublicationDenialCode = access.reason.includes('lacks a current project grant')
        ? 'AUDIENCE_UNGRANTED_MEMBER'
        : 'AUDIENCE_UNRESOLVED'
      return { ok: false, code, reason: access.reason }
    }

    return { ok: true, revision, route, observation, grantKeys }
  }

  private verifyPersonNotRevoked(projectCode: string, targetPersonKey: string): boolean {
    const activeGrants = this.deploymentStore.listFeishuParticipantGrants({ projectCode, status: 'active' })
    const revokedGrants = this.deploymentStore.listFeishuParticipantGrants({ projectCode, status: 'revoked' })
    if (revokedGrants.some(g => personKey(g.person) === targetPersonKey)) return false
    if (activeGrants.some(g => personKey(g.person) === targetPersonKey)) return true
    for (const member of this.deploymentStore.listActiveOrgMembers()) {
      if (member.authorizedProjects.includes(projectCode) && member.feishuPerson && personKey(member.feishuPerson) === targetPersonKey) {
        return true
      }
    }
    const activeRev = this.deploymentStore.currentActiveRevision()
    if (activeRev.manifest !== null && activeRev.projectCode === projectCode) {
      const listed = [...activeRev.manifest.desiredAudience.readers, ...activeRev.manifest.desiredAudience.approvers]
      if (listed.some(p => personKey(p) === targetPersonKey)) {
        // Also ensure no removed org member owned this Feishu identity.
        const removed = this.deploymentStore.listAllOrgMembers().some(
          m => m.status === 'removed' && m.feishuPerson && personKey(m.feishuPerson) === targetPersonKey,
        )
        return !removed
      }
    }
    return false
  }

  /**
   * Evaluate live read/download authorization for one task or immutable artifact version
   * for an authenticated enrolled organization device.
   *
   * @param device - Authenticated enrolled device.
   * @param task - Target cloud task record.
   * @param artifact - Optional specific artifact version (checked for exact group approval).
   * @param options - Whether private detail/bytes are requested (requires confirmed private delivery).
   * @returns Allowed access mode or fail-closed denial.
   */
  async evaluateEnrolledDeviceReadAccess(
    device: AuthenticatedOrgDevice,
    task: CloudTaskProgressRecord,
    artifact?: CloudArtifactVersionRecord,
    options: { readonly requireConfirmedPrivateDelivery?: boolean | undefined } = {},
  ): Promise<
    | { readonly allowed: true; readonly accessMode: 'owner_private' | 'approved_group' }
    | { readonly allowed: false; readonly code: ProjectPublicationDenialCode; readonly reason: string }
  > {
    const verifiedPersons = this.resolveVerifiedFeishuPersonsForMember(device, task.projectCode)
    if (verifiedPersons.length === 0) {
      return {
        allowed: false,
        code: 'ACCESS_DENIED',
        reason: 'Caller lacks an active project membership or verified Feishu identity',
      }
    }
    const callerKeys = new Set(verifiedPersons.map(p => personKey(p)))
    const revision = this.deploymentStore.getRevision(task.revisionId)
    if (!revision || revision.status === 'failed') {
      return { allowed: false, code: 'REVISION_REVOKED', reason: 'Task revision is unavailable or revoked' }
    }

    // 1. Owner private path: matches exact task owner + live non-revoked grant.
    if (callerKeys.has(task.ownerPersonKey)) {
      if (options.requireConfirmedPrivateDelivery === true && task.originAudience === 'private' && task.deliveryStatus !== 'sent') {
        return {
          allowed: false,
          code: 'PRIVATE_DELIVERY_UNCONFIRMED',
          reason: 'Private task detail or artifact download requires confirmed private delivery to the owner',
        }
      }
      return { allowed: true, accessMode: 'owner_private' }
    }

    // 2. Group path: requires either exact recorded publication approval for this artifact's bytes
    //    OR a confirmed group_reply task with verified group-readable sources, PLUS fresh complete
    //    group membership including the caller and all authorized members!
    const candidateGroupChats: string[] = []
    if (artifact !== undefined) {
      candidateGroupChats.push(...artifact.approvedGroupChatIds)
      if (
        artifact.originAudience === 'group'
        && task.recipientPolicy === 'group_reply'
        && task.deliveryStatus === 'sent'
        && artifact.boundGroupChatId !== null
      ) {
        candidateGroupChats.push(artifact.boundGroupChatId)
      }
    } else {
      if (
        task.originAudience === 'group'
        && task.recipientPolicy === 'group_reply'
        && task.deliveryStatus === 'sent'
        && task.boundGroupChatId !== null
      ) {
        candidateGroupChats.push(task.boundGroupChatId)
      }
      for (const [, pub] of this.publicationsTable.entries()) {
        if (pub.taskId === task.taskId && pub.state === 'sent') {
          candidateGroupChats.push(pub.destinationChatId)
        }
      }
    }

    for (const chatId of new Set(candidateGroupChats)) {
      const check = await this.evaluateGroupExposureChecks({
        projectCode: task.projectCode,
        revisionId: task.revisionId,
        destinationChatId: chatId,
        sourceRefs: artifact ? artifact.sourceRefs : task.sourceRefs,
        hasPrivateAttachments: task.hasPrivateAttachments,
      })
      if (!check.ok) continue
      const callerInGroup = check.observation.members.some(memberKey => callerKeys.has(memberKey))
      if (callerInGroup) {
        return { allowed: true, accessMode: 'approved_group' }
      }
    }

    return {
      allowed: false,
      code: 'ACCESS_DENIED',
      reason: 'Caller is neither the task owner nor an authorized current member of an approved destination group',
    }
  }

  /**
   * List tasks authorized for an enrolled organization device, omitting unauthorized tasks,
   * titles, results, and private artifacts.
   *
   * @param device - Authenticated enrolled device.
   * @param filter - Optional project filter.
   * @returns Authorized task progress views.
   */
  async listAuthorizedTasks(
    device: AuthenticatedOrgDevice,
    filter: { readonly projectCode?: string | undefined } = {},
  ): Promise<readonly AuthorizedCloudTaskView[]> {
    const out: AuthorizedCloudTaskView[] = []
    for (const task of this.artifactStore.listTasks()) {
      if (filter.projectCode && task.projectCode !== filter.projectCode) continue
      const auth = await this.evaluateEnrolledDeviceReadAccess(device, task, undefined, {
        requireConfirmedPrivateDelivery: false,
      })
      if (!auth.allowed) continue
      const view = await this.buildAuthorizedTaskView(device, task, auth.accessMode)
      out.push(view)
    }
    return out
  }

  /**
   * Read one task's progress, attachments metadata, and authorized artifacts for an enrolled device.
   *
   * @param device - Authenticated enrolled device.
   * @param taskId - Task identifier.
   * @returns Authorized task detail view.
   */
  async getAuthorizedTask(device: AuthenticatedOrgDevice, taskId: string): Promise<AuthorizedCloudTaskView> {
    const task = this.artifactStore.getTask(taskId)
    if (!task) {
      throw new CloudProjectPublicationError('TASK_NOT_FOUND', 404, `Task '${taskId}' was not found`)
    }
    const auth = await this.evaluateEnrolledDeviceReadAccess(device, task, undefined, {
      requireConfirmedPrivateDelivery: false,
    })
    await this.artifactStore.appendAudit({
      tenantId: task.tenantId,
      projectCode: task.projectCode,
      taskId: task.taskId,
      artifactId: null,
      version: null,
      actorMemberId: device.memberId,
      deviceId: device.deviceId,
      action: 'task_read',
      outcome: auth.allowed ? 'allowed' : 'denied',
      reasonCode: auth.allowed ? null : auth.code,
    })
    if (!auth.allowed) {
      throw new CloudProjectPublicationError(auth.code, 403, auth.reason)
    }
    return this.buildAuthorizedTaskView(device, task, auth.accessMode)
  }

  private async buildAuthorizedTaskView(
    device: AuthenticatedOrgDevice,
    task: CloudTaskProgressRecord,
    accessMode: 'owner_private' | 'approved_group',
  ): Promise<AuthorizedCloudTaskView> {
    const allowPrivateDetail = accessMode === 'owner_private'
      ? (task.originAudience !== 'private' || task.deliveryStatus === 'sent')
      : true
    const attachments = accessMode === 'owner_private'
      ? this.artifactStore.listAttachmentsForTask(task.taskId).map(item => CloudArtifactStore.toPublicAttachmentView(item))
      : []
    const visibleArtifacts: PublicArtifactVersionView[] = []
    for (const artifact of this.artifactStore.listArtifactsForTask(task.taskId)) {
      const artAuth = await this.evaluateEnrolledDeviceReadAccess(device, task, artifact, {
        requireConfirmedPrivateDelivery: true,
      })
      if (artAuth.allowed) {
        visibleArtifacts.push(CloudArtifactStore.toPublicArtifactView(artifact))
      }
    }
    return {
      taskId: task.taskId,
      deliveryKey: task.deliveryKey,
      tenantId: task.tenantId,
      projectCode: task.projectCode,
      employeeId: task.employeeId,
      revisionId: task.revisionId,
      generation: task.generation,
      snapshotVersion: task.snapshotVersion,
      title: task.title,
      originAudience: task.originAudience,
      boundGroupChatId: task.boundGroupChatId,
      recipientPolicy: task.recipientPolicy,
      executionStatus: task.executionStatus,
      deliveryStatus: task.deliveryStatus,
      deliveryMessageId: task.deliveryMessageId,
      deliveryDestination: task.deliveryDestination,
      resultText: allowPrivateDetail ? task.resultText : null,
      resultSha256: allowPrivateDetail ? task.resultSha256 : null,
      sourceRefs: task.sourceRefs,
      hasPrivateAttachments: task.hasPrivateAttachments,
      accessMode,
      attachments,
      artifacts: visibleArtifacts,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      completedAt: task.completedAt,
    }
  }

  /**
   * List immutable artifact versions authorized for an enrolled device.
   *
   * @param device - Authenticated enrolled device.
   * @param filter - Optional taskId or projectCode filter.
   * @returns Authorized public artifact views.
   */
  async listAuthorizedArtifacts(
    device: AuthenticatedOrgDevice,
    filter: { readonly taskId?: string | undefined; readonly projectCode?: string | undefined } = {},
  ): Promise<readonly PublicArtifactVersionView[]> {
    const candidates = filter.taskId
      ? this.artifactStore.listArtifactsForTask(filter.taskId)
      : this.artifactStore.listAllArtifacts()
    const visible: PublicArtifactVersionView[] = []
    for (const artifact of candidates) {
      if (filter.projectCode && artifact.projectCode !== filter.projectCode) continue
      const task = this.artifactStore.getTask(artifact.taskId)
      if (!task) continue
      const auth = await this.evaluateEnrolledDeviceReadAccess(device, task, artifact, {
        requireConfirmedPrivateDelivery: true,
      })
      if (auth.allowed) {
        visible.push(CloudArtifactStore.toPublicArtifactView(artifact))
      }
    }
    return visible
  }

  /**
   * Read one bounded, digest-verified chunk of an immutable artifact version after re-evaluating
   * live device, member, project, ownership, and group-membership authorization on this exact read.
   *
   * @param device - Authenticated enrolled device.
   * @param input - Exact task, artifact version, expected SHA-256 digest, and chunk range.
   * @returns Bounded base64 chunk with digest metadata.
   */
  async readAuthorizedArtifactChunk(
    device: AuthenticatedOrgDevice,
    input: {
      readonly taskId: string
      readonly artifactId: string
      readonly version: number
      readonly expectedSha256: string
      readonly offset: number
      readonly length: number
    },
  ): Promise<ArtifactDownloadChunkResult> {
    const task = this.artifactStore.getTask(input.taskId)
    const artifact = this.artifactStore.getArtifactVersion(input.artifactId, input.version)
    if (!task || !artifact || artifact.taskId !== task.taskId) {
      throw new CloudProjectPublicationError(
        'ARTIFACT_NOT_FOUND',
        404,
        `Artifact '${input.artifactId}@v${input.version}' for task '${input.taskId}' was not found`,
      )
    }
    const auth = await this.evaluateEnrolledDeviceReadAccess(device, task, artifact, {
      requireConfirmedPrivateDelivery: true,
    })
    await this.artifactStore.appendAudit({
      tenantId: task.tenantId,
      projectCode: task.projectCode,
      taskId: task.taskId,
      artifactId: artifact.artifactId,
      version: artifact.version,
      actorMemberId: device.memberId,
      deviceId: device.deviceId,
      action: 'artifact_chunk',
      outcome: auth.allowed ? 'allowed' : 'denied',
      reasonCode: auth.allowed ? null : auth.code,
    })
    if (!auth.allowed) {
      throw new CloudProjectPublicationError(auth.code, 403, auth.reason)
    }
    return this.artifactStore.readVerifiedChunk({
      artifactId: input.artifactId,
      version: input.version,
      expectedSha256: input.expectedSha256,
      offset: input.offset,
      length: input.length,
    })
  }

  /**
   * Submit a private-to-group publication request as the task owner via enrolled device (Desktop or CLI).
   * Validates ownership, exact payload digest, bound group route, complete live audience, and
   * verified readable-source evidence before creating or deduplicating a `pending_approval` record.
   *
   * @param device - Authenticated enrolled organization device of the task owner.
   * @param input - Task, bound destination, and exact text or artifact version payload.
   * @param surface - Requesting surface for redacted audit trail.
   * @returns Created or deduplicated durable project publication record.
   */
  requestPublication(
    device: AuthenticatedOrgDevice,
    input: SubmitProjectPublicationInput,
    surface: 'desktop_broker' | 'cli_request' = 'desktop_broker',
  ): Promise<{ readonly record: CloudProjectPublicationRecord; readonly deduplicated: boolean }> {
    return this.serialized(async () => {
      const task = this.artifactStore.getTask(input.taskId)
      if (!task) {
        throw new CloudProjectPublicationError('TASK_NOT_FOUND', 404, `Task '${input.taskId}' was not found`)
      }
      if (task.executionStatus !== 'completed') {
        throw new CloudProjectPublicationError('TASK_NOT_COMPLETED', 409, `Task '${input.taskId}' is not completed`)
      }
      const verifiedPersons = this.resolveVerifiedFeishuPersonsForMember(device, task.projectCode)
      if (verifiedPersons.length === 0) {
        throw new CloudProjectPublicationError(
          'MISSING_VERIFIED_FEISHU_BINDING',
          403,
          'Caller lacks an active project membership or verified Feishu identity binding',
        )
      }
      const ownerPerson = verifiedPersons.find(p => personKey(p) === task.ownerPersonKey)
      if (!ownerPerson) {
        throw new CloudProjectPublicationError(
          'NOT_TASK_OWNER',
          403,
          'Only the task owner can request private-to-group publication of this task',
        )
      }

      let summaryText: string
      let artifact: CloudArtifactVersionRecord | undefined
      let sourceRefs: readonly string[] = task.sourceRefs

      if (input.payloadKind === 'artifact_version') {
        if (!input.artifactId || !input.artifactVersion) {
          throw new CloudProjectPublicationError(
            'ARTIFACT_NOT_FOUND',
            400,
            'artifactId and artifactVersion are required for artifact_version publication',
          )
        }
        artifact = this.artifactStore.getArtifactVersion(input.artifactId, input.artifactVersion)
        if (!artifact || artifact.taskId !== task.taskId) {
          throw new CloudProjectPublicationError(
            'ARTIFACT_NOT_FOUND',
            404,
            `Artifact '${input.artifactId}@v${input.artifactVersion}' does not belong to task '${task.taskId}'`,
          )
        }
        sourceRefs = artifact.sourceRefs.length > 0 ? artifact.sourceRefs : task.sourceRefs
        const rawCaption = input.summaryText?.trim()
          || `已批准成果发布：${artifact.title} (${artifact.fileName} ${artifact.versionLabel}, sha256:${artifact.sha256.slice(0, 12)})`
        summaryText = sanitizeOutboundText(rawCaption)
      } else {
        const rawText = input.summaryText ?? task.resultText ?? ''
        summaryText = sanitizeOutboundText(rawText)
        if (input.summaryText !== undefined && summaryText !== input.summaryText) {
          throw new CloudProjectPublicationError(
            'SUMMARY_INVALID',
            400,
            'Summary text must already be sanitized so approved bytes match outbound bytes',
          )
        }
      }

      if (summaryText.includes('\0') || summaryText.trim() === '') {
        throw new CloudProjectPublicationError('SUMMARY_INVALID', 400, 'Publication summary text cannot be empty')
      }
      if (Buffer.byteLength(summaryText, 'utf8') > this.maxSummaryBytes) {
        throw new CloudProjectPublicationError('SUMMARY_INVALID', 400, `Summary text exceeds ${this.maxSummaryBytes} bytes`)
      }

      const exposure = await this.evaluateGroupExposureChecks({
        projectCode: task.projectCode,
        revisionId: task.revisionId,
        destinationChatId: input.destinationChatId,
        sourceRefs,
        hasPrivateAttachments: task.hasPrivateAttachments,
      })
      if (!exposure.ok) {
        throw new CloudProjectPublicationError(exposure.code, 403, exposure.reason)
      }

      const approvers = this.resolveDesignatedApproversForRevision(exposure.revision, exposure.route)
      if (approvers.length === 0) {
        throw new CloudProjectPublicationError(
          'NOT_DESIGNATED_MANAGER',
          403,
          'Published revision declares no designated Feishu approvers for this bound group',
        )
      }

      const summarySha256 = hashText(summaryText)
      const bindingDigest = computeProjectPublicationBindingDigest({
        tenantId: task.tenantId,
        projectCode: task.projectCode,
        taskId: task.taskId,
        revisionId: task.revisionId,
        sourceSnapshotVersion: task.snapshotVersion,
        destinationChatId: exposure.route.chatId,
        payloadKind: input.payloadKind,
        summarySha256,
        artifactId: artifact?.artifactId ?? null,
        artifactVersion: artifact?.version ?? null,
        artifactSha256: artifact?.sha256 ?? null,
        sourceRefs,
      })

      const nowMs = this.now().getTime()
      const nowIso = new Date(nowMs).toISOString()

      // Idempotent deduplication by exact clientRequestId or active identical bindingDigest.
      for (const [, existing] of this.publicationsTable.entries()) {
        if (existing.clientRequestId === input.clientRequestId && existing.requesterPersonKey === task.ownerPersonKey) {
          if (existing.bindingDigest !== bindingDigest) {
            throw new CloudProjectPublicationError(
              'BINDING_MISMATCH',
              409,
              'clientRequestId was already used for a different publication payload',
              existing,
            )
          }
          return { record: existing, deduplicated: true }
        }
        if (
          existing.bindingDigest === bindingDigest
          && existing.requesterPersonKey === task.ownerPersonKey
          && (existing.state === 'pending_approval' || existing.state === 'approved_queued' || existing.state === 'sending' || existing.state === 'sent')
          && Date.parse(existing.expiresAt) > nowMs
        ) {
          return { record: existing, deduplicated: true }
        }
      }

      const record: CloudProjectPublicationRecord = {
        publicationId: randomUUID(),
        clientRequestId: input.clientRequestId,
        bindingDigest,
        idempotencyKey: derivePublicationIdempotencyKey(bindingDigest),
        tenantId: task.tenantId,
        projectCode: task.projectCode,
        employeeId: task.employeeId,
        taskId: task.taskId,
        deliveryKey: task.deliveryKey,
        revisionId: task.revisionId,
        generation: task.generation,
        sourceSnapshotVersion: task.snapshotVersion,
        payloadKind: input.payloadKind,
        summaryText,
        summarySha256,
        artifactId: artifact?.artifactId ?? null,
        artifactVersion: artifact?.version ?? null,
        artifactFileName: artifact?.fileName ?? null,
        artifactSha256: artifact?.sha256 ?? null,
        artifactBytes: artifact?.bytes ?? null,
        artifactKind: artifact?.kind ?? null,
        sourceRefs: [...sourceRefs],
        destinationChatId: exposure.route.chatId,
        destinationRouteId: exposure.route.routeId,
        destinationAppId: exposure.route.appId,
        destinationFeishuTenantId: exposure.route.feishuTenantId ?? exposure.route.tenantId,
        requesterMemberId: device.memberId,
        requesterPersonKey: task.ownerPersonKey,
        designatedApprovers: approvers.map(a => ({
          personKey: a.personKey,
          appId: a.person.appId,
          tenantId: a.person.tenantId,
          family: a.person.family,
          value: a.person.value,
          resolvedMemberId: a.resolvedMemberId,
        })),
        state: 'pending_approval',
        expiresAt: new Date(nowMs + this.approvalTtlMs).toISOString(),
        decidedAt: null,
        decidedByMemberId: null,
        decidedByPersonKey: null,
        decisionSurface: null,
        decisionReason: null,
        feishuCard: null,
        sendAttempts: 0,
        lastAttemptAt: null,
        sentAt: null,
        platformMessageId: null,
        denialCode: null,
        lastError: null,
        settlement: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      }
      await this.publicationsTable.put(record.publicationId, record)
      await this.appendAudit({
        tenantId: record.tenantId,
        projectCode: record.projectCode,
        publicationId: record.publicationId,
        taskId: record.taskId,
        revisionId: record.revisionId,
        actorMemberId: device.memberId,
        actorPersonKey: record.requesterPersonKey,
        surface,
        action: 'request',
        outcome: 'allowed',
        reasonCode: null,
        destinationChatId: record.destinationChatId,
        platformMessageId: null,
      })
      return { record, deduplicated: false }
    })
  }

  /**
   * Bind a published Feishu approval card message ID to a pending project publication so
   * Feishu card clicks can serve as an additional confirmation surface.
   *
   * @param input - Publication ID, verified manager DM chat ID, and Feishu open_message_id.
   * @returns Updated project publication record.
   */
  bindFeishuApprovalCard(input: {
    readonly publicationId: string
    readonly chatId: string
    readonly openMessageId: string
  }): Promise<CloudProjectPublicationRecord> {
    return this.serialized(async () => {
      const current = this.publicationsTable.get(input.publicationId)
      if (!current) {
        throw new CloudProjectPublicationError('PUBLICATION_NOT_FOUND', 404, `Publication '${input.publicationId}' was not found`)
      }
      if (current.state !== 'pending_approval') {
        throw new CloudProjectPublicationError(
          'INVALID_STATE_TRANSITION',
          409,
          `Cannot bind approval card when publication is in state '${current.state}'`,
          current,
        )
      }
      const nowIso = this.now().toISOString()
      const updated: CloudProjectPublicationRecord = {
        ...current,
        feishuCard: {
          chatId: input.chatId,
          openMessageId: input.openMessageId,
          publishedAt: nowIso,
        },
        updatedAt: nowIso,
      }
      await this.publicationsTable.put(updated.publicationId, updated)
      return updated
    })
  }

  /**
   * List project publication requests visible to an enrolled member (either as task owner/requester
   * or as a currently designated manager for the request's project and revision).
   * Never exposes host admin privileges and never leaks unrelated members' requests.
   *
   * @param device - Authenticated enrolled organization device.
   * @param filter - Optional status and project filter.
   * @returns Visible requests, pending manager count, and whether caller is a designated manager for any item.
   */
  listPublicationsForDevice(
    device: AuthenticatedOrgDevice,
    filter: { readonly status?: ProjectPublicationState | undefined; readonly projectCode?: string | undefined } = {},
  ): {
    readonly requests: readonly (CloudProjectPublicationRecord & { readonly viewerRole: 'manager' | 'requester' | 'both' })[]
    readonly pendingManagerCount: number
  } {
    const nowMs = this.now().getTime()
    const visible: Array<CloudProjectPublicationRecord & { readonly viewerRole: 'manager' | 'requester' | 'both' }> = []
    let pendingManagerCount = 0

    for (const [, raw] of this.publicationsTable.entries()) {
      if (filter.projectCode && raw.projectCode !== filter.projectCode) continue
      const effectiveState: ProjectPublicationState = raw.state === 'pending_approval' && Date.parse(raw.expiresAt) <= nowMs
        ? 'expired'
        : raw.state
      const record: CloudProjectPublicationRecord = effectiveState === raw.state ? raw : { ...raw, state: 'expired' }

      const verifiedPersons = this.resolveVerifiedFeishuPersonsForMember(device, record.projectCode)
      if (verifiedPersons.length === 0) continue
      const callerKeys = new Set(verifiedPersons.map(p => personKey(p)))

      const isRequester = callerKeys.has(record.requesterPersonKey)
      const revision = this.deploymentStore.getRevision(record.revisionId)
      const route = this.deploymentStore.listBoundGroupRoutes().find(r => r.routeId === record.destinationRouteId)
      const managerCheck = revision && route
        ? this.isMemberDesignatedManagerFor(device, record.projectCode, revision, route)
        : { ok: false as const }
      const isManager = managerCheck.ok

      if (!isRequester && !isManager) continue
      if (isManager && record.state === 'pending_approval') {
        pendingManagerCount += 1
      }
      if (filter.status && record.state !== filter.status) continue
      const viewerRole = isManager && isRequester ? 'both' : isManager ? 'manager' : 'requester'
      visible.push({ ...record, viewerRole })
    }

    visible.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    return { requests: visible, pendingManagerCount }
  }

  /**
   * Read one project publication request for an enrolled requester or designated manager.
   *
   * @param device - Authenticated enrolled organization device.
   * @param publicationId - Project publication UUID.
   * @returns Matching project publication record with viewer role.
   */
  getPublicationForDevice(
    device: AuthenticatedOrgDevice,
    publicationId: string,
  ): CloudProjectPublicationRecord & { readonly viewerRole: 'manager' | 'requester' | 'both' } {
    const record = this.publicationsTable.get(publicationId)
    if (!record) {
      throw new CloudProjectPublicationError('PUBLICATION_NOT_FOUND', 404, `Publication '${publicationId}' was not found`)
    }
    const list = this.listPublicationsForDevice(device, { projectCode: record.projectCode })
    const found = list.requests.find(item => item.publicationId === publicationId)
    if (!found) {
      throw new CloudProjectPublicationError(
        'ACCESS_DENIED',
        403,
        'Caller is neither the task owner nor a designated project manager for this publication',
      )
    }
    return found
  }

  /**
   * Approve or reject a pending project publication request via enrolled-device operation
   * (invoked by Octopus Desktop after native broker confirmation).
   * Explicitly separates designated project manager approval from host SSH admin privilege:
   * an undesignated host administrator is rejected, while a designated non-host manager succeeds.
   *
   * @param device - Authenticated enrolled organization device of the deciding manager.
   * @param input - Exact pinned publication identifiers, digest assertions, and decision.
   * @returns Updated durable publication record (and dispatch result if `autoDispatch` ran).
   */
  decideByEnrolledManager(
    device: AuthenticatedOrgDevice,
    input: DecideProjectPublicationInput,
  ): Promise<{ readonly record: CloudProjectPublicationRecord }> {
    return this.serialized(async () => {
      const current = this.publicationsTable.get(input.publicationId)
      if (!current) {
        throw new CloudProjectPublicationError('PUBLICATION_NOT_FOUND', 404, `Publication '${input.publicationId}' was not found`)
      }
      const revision = this.deploymentStore.getRevision(current.revisionId)
      const route = this.deploymentStore.listBoundGroupRoutes().find(r => r.routeId === current.destinationRouteId)
      if (!revision || !route) {
        throw new CloudProjectPublicationError('DESTINATION_NOT_BOUND', 403, 'Published revision or bound route is unavailable', current)
      }
      const managerAuth = this.isMemberDesignatedManagerFor(device, current.projectCode, revision, route)
      if (!managerAuth.ok) {
        await this.appendAudit({
          tenantId: current.tenantId,
          projectCode: current.projectCode,
          publicationId: current.publicationId,
          taskId: current.taskId,
          revisionId: current.revisionId,
          actorMemberId: device.memberId,
          actorPersonKey: null,
          surface: 'desktop_broker',
          action: input.decision,
          outcome: 'denied',
          reasonCode: managerAuth.code,
          destinationChatId: current.destinationChatId,
          platformMessageId: null,
        })
        throw new CloudProjectPublicationError(managerAuth.code, 403, managerAuth.reason, current)
      }
      return this.commitManagerDecisionLocked(current, {
        decision: input.decision,
        actorMemberId: device.memberId,
        actorPersonKey: managerAuth.personKey,
        surface: 'desktop_broker',
        expectedTaskId: input.expectedTaskId,
        expectedRevisionId: input.expectedRevisionId,
        expectedDestinationChatId: input.expectedDestinationChatId,
        expectedBindingDigest: input.expectedBindingDigest,
        expectedSummarySha256: input.expectedSummarySha256,
        expectedArtifactId: input.expectedArtifactId,
        expectedArtifactVersion: input.expectedArtifactVersion,
        expectedArtifactSha256: input.expectedArtifactSha256,
        reason: input.reason,
        autoDispatch: input.autoDispatch,
      })
    })
  }

  /**
   * Process an authenticated Feishu interactive card confirmation callback as an additional
   * confirmation surface after enforcing equivalent identity, private-DM, single-use, binding,
   * and live route/audience/source-readability checks.
   *
   * @param input - Authenticated Feishu card callback fields.
   * @returns Updated durable publication record.
   */
  decideByFeishuCard(
    input: FeishuCardProjectPublicationDecisionInput,
  ): Promise<{ readonly record: CloudProjectPublicationRecord }> {
    return this.serialized(async () => {
      if (this.consumedCallbacksTable.get(input.callbackEventId) !== undefined) {
        throw new CloudProjectPublicationError('CALLBACK_REPLAYED', 409, 'Approval card callback was already consumed')
      }
      const current = this.publicationsTable.get(input.publicationId)
      if (!current) {
        throw new CloudProjectPublicationError('PUBLICATION_NOT_FOUND', 404, `Publication '${input.publicationId}' was not found`)
      }
      if (!current.feishuCard || current.feishuCard.openMessageId !== input.openMessageId || current.feishuCard.chatId !== input.chatId) {
        throw new CloudProjectPublicationError(
          'APPROVAL_CHANNEL_UNAUTHORIZED',
          403,
          'Feishu card callback does not match the bound private approval prompt',
          current,
        )
      }
      if (input.chatKind !== 'dm') {
        throw new CloudProjectPublicationError(
          'APPROVAL_CHANNEL_UNAUTHORIZED',
          403,
          'Feishu card approval must originate from the designated manager private DM',
          current,
        )
      }
      if (this.dmVerifier && !this.dmVerifier.verifyPrivateDm({ person: input.actor, chatId: input.chatId })) {
        throw new CloudProjectPublicationError(
          'APPROVAL_CHANNEL_UNAUTHORIZED',
          403,
          'Feishu callback chat is not a verified active private DM for the designated manager',
          current,
        )
      }
      const revision = this.deploymentStore.getRevision(current.revisionId)
      const route = this.deploymentStore.listBoundGroupRoutes().find(r => r.routeId === current.destinationRouteId)
      if (!revision || !route) {
        throw new CloudProjectPublicationError('DESTINATION_NOT_BOUND', 403, 'Published revision or bound route is unavailable', current)
      }
      const approvers = this.resolveDesignatedApproversForRevision(revision, route)
      const matchedApprover = approvers.find(candidate => matchesPerson(candidate.person, input.actor))
      if (!matchedApprover || !this.verifyPersonNotRevoked(current.projectCode, matchedApprover.personKey)) {
        throw new CloudProjectPublicationError(
          'NOT_DESIGNATED_MANAGER',
          403,
          'Feishu card actor is not an active designated approver for this project publication',
          current,
        )
      }
      if (matchedApprover.resolvedMemberId !== null) {
        const linkedMember = this.deploymentStore.getOrgMember(matchedApprover.resolvedMemberId)
        if (!linkedMember || linkedMember.status !== 'active' || !linkedMember.authorizedProjects.includes(current.projectCode)) {
          throw new CloudProjectPublicationError(
            'MANAGER_REVOKED',
            403,
            'Designated manager no longer retains active project approval rights',
            current,
          )
        }
      }

      const result = await this.commitManagerDecisionLocked(current, {
        decision: input.decision,
        actorMemberId: matchedApprover.resolvedMemberId,
        actorPersonKey: matchedApprover.personKey,
        surface: 'feishu_card',
        expectedTaskId: input.expectedTaskId,
        expectedRevisionId: input.expectedRevisionId,
        expectedDestinationChatId: input.expectedDestinationChatId,
        expectedBindingDigest: input.expectedBindingDigest,
        reason: input.reason,
        autoDispatch: input.autoDispatch,
      })
      await this.consumedCallbacksTable.put(input.callbackEventId, {
        callbackEventId: input.callbackEventId,
        publicationId: current.publicationId,
        consumedAt: this.now().toISOString(),
      })
      return result
    })
  }

  private async commitManagerDecisionLocked(
    current: CloudProjectPublicationRecord,
    input: {
      readonly decision: 'approve' | 'reject'
      readonly actorMemberId: string | null
      readonly actorPersonKey: string
      readonly surface: 'desktop_broker' | 'feishu_card'
      readonly expectedTaskId: string
      readonly expectedRevisionId: string
      readonly expectedDestinationChatId: string
      readonly expectedBindingDigest: string
      readonly expectedSummarySha256?: string | undefined
      readonly expectedArtifactId?: string | null | undefined
      readonly expectedArtifactVersion?: number | null | undefined
      readonly expectedArtifactSha256?: string | null | undefined
      readonly reason?: string | undefined
      readonly autoDispatch?: boolean | undefined
    },
  ): Promise<{ readonly record: CloudProjectPublicationRecord }> {
    const nowMs = this.now().getTime()
    const nowIso = new Date(nowMs).toISOString()

    if (current.state !== 'pending_approval') {
      throw new CloudProjectPublicationError(
        'INVALID_STATE_TRANSITION',
        409,
        `Publication is already in state '${current.state}' and cannot be decided again`,
        current,
      )
    }
    if (Date.parse(current.expiresAt) <= nowMs) {
      const expired: CloudProjectPublicationRecord = {
        ...current,
        state: 'expired',
        denialCode: 'PUBLICATION_EXPIRED',
        lastError: 'Publication approval request expired before confirmation',
        updatedAt: nowIso,
      }
      await this.publicationsTable.put(expired.publicationId, expired)
      await this.appendAudit({
        tenantId: expired.tenantId,
        projectCode: expired.projectCode,
        publicationId: expired.publicationId,
        taskId: expired.taskId,
        revisionId: expired.revisionId,
        actorMemberId: input.actorMemberId,
        actorPersonKey: input.actorPersonKey,
        surface: input.surface,
        action: 'expire',
        outcome: 'denied',
        reasonCode: 'PUBLICATION_EXPIRED',
        destinationChatId: expired.destinationChatId,
        platformMessageId: null,
      })
      throw new CloudProjectPublicationError('PUBLICATION_EXPIRED', 409, 'Publication approval request has expired', expired)
    }

    // Strict pinning assertions against exact task, revision, destination, digest, and artifact version.
    if (
      input.expectedTaskId !== current.taskId
      || input.expectedRevisionId !== current.revisionId
      || input.expectedDestinationChatId !== current.destinationChatId
      || input.expectedBindingDigest !== current.bindingDigest
      || (input.expectedSummarySha256 !== undefined && input.expectedSummarySha256 !== current.summarySha256)
      || (input.expectedArtifactId !== undefined && input.expectedArtifactId !== current.artifactId)
      || (input.expectedArtifactVersion !== undefined && input.expectedArtifactVersion !== current.artifactVersion)
      || (input.expectedArtifactSha256 !== undefined && input.expectedArtifactSha256 !== current.artifactSha256)
    ) {
      throw new CloudProjectPublicationError(
        'BINDING_MISMATCH',
        409,
        'Approval payload does not match the exact pinned task, revision, content digest, or destination',
        current,
      )
    }

    if (input.decision === 'reject') {
      const rejected: CloudProjectPublicationRecord = {
        ...current,
        state: 'rejected',
        decidedAt: nowIso,
        decidedByMemberId: input.actorMemberId,
        decidedByPersonKey: input.actorPersonKey,
        decisionSurface: input.surface,
        decisionReason: input.reason?.trim() || 'Rejected by designated project manager',
        updatedAt: nowIso,
      }
      await this.publicationsTable.put(rejected.publicationId, rejected)
      await this.appendAudit({
        tenantId: rejected.tenantId,
        projectCode: rejected.projectCode,
        publicationId: rejected.publicationId,
        taskId: rejected.taskId,
        revisionId: rejected.revisionId,
        actorMemberId: input.actorMemberId,
        actorPersonKey: input.actorPersonKey,
        surface: input.surface,
        action: 'reject',
        outcome: 'allowed',
        reasonCode: null,
        destinationChatId: rejected.destinationChatId,
        platformMessageId: null,
      })
      return { record: rejected }
    }

    // Re-verify live task integrity, requester grant, bound route, complete audience, and source readability!
    const liveCheck = await this.verifyLiveDispatchEligibility(current, input.actorPersonKey)
    if (!liveCheck.ok) {
      const suppressedState: ProjectPublicationState = liveCheck.suspend ? 'suspended' : 'suppressed'
      const updated: CloudProjectPublicationRecord = {
        ...current,
        state: suppressedState,
        denialCode: liveCheck.code,
        lastError: liveCheck.reason,
        updatedAt: nowIso,
      }
      await this.publicationsTable.put(updated.publicationId, updated)
      await this.appendAudit({
        tenantId: updated.tenantId,
        projectCode: updated.projectCode,
        publicationId: updated.publicationId,
        taskId: updated.taskId,
        revisionId: updated.revisionId,
        actorMemberId: input.actorMemberId,
        actorPersonKey: input.actorPersonKey,
        surface: input.surface,
        action: liveCheck.suspend ? 'suspend' : 'suppress',
        outcome: 'denied',
        reasonCode: liveCheck.code,
        destinationChatId: updated.destinationChatId,
        platformMessageId: null,
      })
      throw new CloudProjectPublicationError(liveCheck.code, 403, liveCheck.reason, updated)
    }

    const approved: CloudProjectPublicationRecord = {
      ...current,
      state: 'approved_queued',
      decidedAt: nowIso,
      decidedByMemberId: input.actorMemberId,
      decidedByPersonKey: input.actorPersonKey,
      decisionSurface: input.surface,
      decisionReason: input.reason?.trim() || null,
      updatedAt: nowIso,
    }
    await this.publicationsTable.put(approved.publicationId, approved)
    await this.appendAudit({
      tenantId: approved.tenantId,
      projectCode: approved.projectCode,
      publicationId: approved.publicationId,
      taskId: approved.taskId,
      revisionId: approved.revisionId,
      actorMemberId: input.actorMemberId,
      actorPersonKey: input.actorPersonKey,
      surface: input.surface,
      action: 'approve',
      outcome: 'allowed',
      reasonCode: null,
      destinationChatId: approved.destinationChatId,
      platformMessageId: null,
    })

    if (input.autoDispatch === true && this.sender !== undefined) {
      const dispatched = await this.dispatchLocked(approved.publicationId)
      return { record: dispatched }
    }
    return { record: approved }
  }

  /**
   * Dispatch one approved project publication after re-evaluating ALL live authorization,
   * group membership, and readable-source invariants immediately before send.
   * Suspends if group membership changed and suppresses if grants or revision were revoked.
   *
   * @param publicationId - Durable project publication UUID.
   * @returns Updated durable publication record.
   */
  dispatchPublication(publicationId: string): Promise<CloudProjectPublicationRecord> {
    return this.serialized(() => this.dispatchLocked(publicationId))
  }

  private async verifyLiveDispatchEligibility(
    record: CloudProjectPublicationRecord,
    decidingManagerPersonKey: string | null,
  ): Promise<
    | { readonly ok: true }
    | { readonly ok: false; readonly code: ProjectPublicationDenialCode; readonly reason: string; readonly suspend: boolean }
  > {
    if (hashText(record.summaryText) !== record.summarySha256) {
      return { ok: false, code: 'BINDING_MISMATCH', reason: 'Stored summary digest no longer matches summary text', suspend: false }
    }
    const task = this.artifactStore.getTask(record.taskId)
    if (!task || task.executionStatus !== 'completed') {
      return { ok: false, code: 'TASK_NOT_FOUND', reason: 'Underlying task is unavailable', suspend: false }
    }
    if (record.payloadKind === 'artifact_version') {
      if (!record.artifactId || !record.artifactVersion || !record.artifactSha256) {
        return { ok: false, code: 'ARTIFACT_NOT_FOUND', reason: 'Artifact binding fields are missing', suspend: false }
      }
      const artifact = this.artifactStore.getArtifactVersion(record.artifactId, record.artifactVersion)
      if (!artifact || artifact.taskId !== record.taskId || artifact.sha256 !== record.artifactSha256) {
        return { ok: false, code: 'ARTIFACT_DIGEST_MISMATCH', reason: 'Artifact version or digest changed', suspend: false }
      }
    }
    if (!this.verifyPersonNotRevoked(record.projectCode, record.requesterPersonKey)) {
      return { ok: false, code: 'REQUESTER_REVOKED', reason: 'Task owner grant or membership was revoked', suspend: false }
    }
    if (record.requesterMemberId !== null) {
      const reqMember = this.deploymentStore.getOrgMember(record.requesterMemberId)
      if (!reqMember || reqMember.status !== 'active' || !reqMember.authorizedProjects.includes(record.projectCode)) {
        return { ok: false, code: 'REQUESTER_REVOKED', reason: 'Task owner organization membership was removed', suspend: false }
      }
    }
    const managerKey = decidingManagerPersonKey ?? record.decidedByPersonKey
    if (managerKey !== null) {
      if (!this.verifyPersonNotRevoked(record.projectCode, managerKey)) {
        return { ok: false, code: 'MANAGER_REVOKED', reason: 'Designated manager grant was revoked', suspend: false }
      }
      if (record.decidedByMemberId !== null) {
        const mgrMember = this.deploymentStore.getOrgMember(record.decidedByMemberId)
        if (!mgrMember || mgrMember.status !== 'active' || !mgrMember.authorizedProjects.includes(record.projectCode)) {
          return { ok: false, code: 'MANAGER_REVOKED', reason: 'Designated manager membership was removed', suspend: false }
        }
      }
    }

    const exposure = await this.evaluateGroupExposureChecks({
      projectCode: record.projectCode,
      revisionId: record.revisionId,
      destinationChatId: record.destinationChatId,
      sourceRefs: record.sourceRefs,
      hasPrivateAttachments: task.hasPrivateAttachments,
    })
    if (!exposure.ok) {
      const suspend = exposure.code === 'AUDIENCE_UNRESOLVED' || exposure.code === 'AUDIENCE_UNGRANTED_MEMBER'
      return { ok: false, code: exposure.code, reason: exposure.reason, suspend }
    }
    if (managerKey !== null) {
      const approvers = this.resolveDesignatedApproversForRevision(exposure.revision, exposure.route)
      if (!approvers.some(a => a.personKey === managerKey)) {
        return {
          ok: false,
          code: 'MANAGER_REVOKED',
          reason: 'Deciding actor is no longer listed as a designated approver for this revision',
          suspend: false,
        }
      }
    }
    return { ok: true }
  }

  private async dispatchLocked(publicationId: string): Promise<CloudProjectPublicationRecord> {
    const current = this.publicationsTable.get(publicationId)
    if (!current) {
      throw new CloudProjectPublicationError('PUBLICATION_NOT_FOUND', 404, `Publication '${publicationId}' was not found`)
    }
    if (current.state === 'sent') return current
    if (current.state === 'uncertain') {
      throw new CloudProjectPublicationError(
        'INVALID_STATE_TRANSITION',
        409,
        'Uncertain delivery requires explicit reconciliation before any retry',
        current,
      )
    }
    if (current.state !== 'approved_queued' && current.state !== 'suspended') {
      throw new CloudProjectPublicationError(
        'INVALID_STATE_TRANSITION',
        409,
        `Publication in state '${current.state}' cannot be dispatched`,
        current,
      )
    }

    const nowIso = this.now().toISOString()
    const check = await this.verifyLiveDispatchEligibility(current, current.decidedByPersonKey)
    if (!check.ok) {
      const nextState: ProjectPublicationState = check.suspend ? 'suspended' : 'suppressed'
      const updated: CloudProjectPublicationRecord = {
        ...current,
        state: nextState,
        denialCode: check.code,
        lastError: check.reason,
        updatedAt: nowIso,
      }
      await this.publicationsTable.put(updated.publicationId, updated)
      await this.appendAudit({
        tenantId: updated.tenantId,
        projectCode: updated.projectCode,
        publicationId: updated.publicationId,
        taskId: updated.taskId,
        revisionId: updated.revisionId,
        actorMemberId: updated.decidedByMemberId,
        actorPersonKey: updated.decidedByPersonKey,
        surface: 'system_dispatch',
        action: check.suspend ? 'suspend' : 'suppress',
        outcome: 'denied',
        reasonCode: check.code,
        destinationChatId: updated.destinationChatId,
        platformMessageId: null,
      })
      return updated
    }

    if (!this.sender) {
      throw new CloudProjectPublicationError(
        'SENDER_UNAVAILABLE',
        503,
        'Outbound group sender is not connected to dispatch approved publication',
        current,
      )
    }

    const sending: CloudProjectPublicationRecord = {
      ...current,
      state: 'sending',
      sendAttempts: current.sendAttempts + 1,
      lastAttemptAt: nowIso,
      denialCode: null,
      lastError: null,
      updatedAt: nowIso,
    }
    await this.publicationsTable.put(sending.publicationId, sending)

    let outcome: TextPublicationSendOutcome
    try {
      outcome = await this.sender.sendApprovedPublication({
        publicationId: sending.publicationId,
        idempotencyKey: sending.idempotencyKey,
        appId: sending.destinationAppId,
        feishuTenantId: sending.destinationFeishuTenantId,
        destinationChatId: sending.destinationChatId,
        text: sending.summaryText,
        summarySha256: sending.summarySha256,
        taskId: sending.taskId,
        revisionId: sending.revisionId,
        artifactId: sending.artifactId,
        artifactVersion: sending.artifactVersion,
        artifactSha256: sending.artifactSha256,
      })
    } catch (error) {
      outcome = normalizeSendError(error)
    }

    const doneIso = this.now().toISOString()
    if (outcome.kind === 'sent') {
      const cleanId = outcome.platformMessageId.trim()
      if (cleanId === '') {
        const uncertain: CloudProjectPublicationRecord = {
          ...sending,
          state: 'uncertain',
          lastError: 'Outbound sender reported sent without a non-empty platformMessageId',
          updatedAt: doneIso,
        }
        await this.publicationsTable.put(uncertain.publicationId, uncertain)
        await this.appendAudit({
          tenantId: uncertain.tenantId,
          projectCode: uncertain.projectCode,
          publicationId: uncertain.publicationId,
          taskId: uncertain.taskId,
          revisionId: uncertain.revisionId,
          actorMemberId: uncertain.decidedByMemberId,
          actorPersonKey: uncertain.decidedByPersonKey,
          surface: 'system_dispatch',
          action: 'dispatch',
          outcome: 'uncertain',
          reasonCode: null,
          destinationChatId: uncertain.destinationChatId,
          platformMessageId: null,
        })
        return uncertain
      }
      const sent: CloudProjectPublicationRecord = {
        ...sending,
        state: 'sent',
        sentAt: doneIso,
        platformMessageId: cleanId,
        updatedAt: doneIso,
      }
      await this.publicationsTable.put(sent.publicationId, sent)
      if (sent.payloadKind === 'artifact_version' && sent.artifactId && sent.artifactVersion && sent.artifactSha256) {
        await this.artifactStore.markArtifactApprovedForGroup({
          artifactId: sent.artifactId,
          version: sent.artifactVersion,
          expectedSha256: sent.artifactSha256,
          groupChatId: sent.destinationChatId,
          publicationId: sent.publicationId,
          actorMemberId: sent.decidedByMemberId,
        })
      }
      await this.appendAudit({
        tenantId: sent.tenantId,
        projectCode: sent.projectCode,
        publicationId: sent.publicationId,
        taskId: sent.taskId,
        revisionId: sent.revisionId,
        actorMemberId: sent.decidedByMemberId,
        actorPersonKey: sent.decidedByPersonKey,
        surface: 'system_dispatch',
        action: 'dispatch',
        outcome: 'sent',
        reasonCode: null,
        destinationChatId: sent.destinationChatId,
        platformMessageId: cleanId,
      })
      return sent
    }

    if (outcome.kind === 'uncertain') {
      const uncertain: CloudProjectPublicationRecord = {
        ...sending,
        state: 'uncertain',
        lastError: outcome.error.slice(0, 512),
        updatedAt: doneIso,
      }
      await this.publicationsTable.put(uncertain.publicationId, uncertain)
      await this.appendAudit({
        tenantId: uncertain.tenantId,
        projectCode: uncertain.projectCode,
        publicationId: uncertain.publicationId,
        taskId: uncertain.taskId,
        revisionId: uncertain.revisionId,
        actorMemberId: uncertain.decidedByMemberId,
        actorPersonKey: uncertain.decidedByPersonKey,
        surface: 'system_dispatch',
        action: 'dispatch',
        outcome: 'uncertain',
        reasonCode: null,
        destinationChatId: uncertain.destinationChatId,
        platformMessageId: null,
      })
      return uncertain
    }

    const failed: CloudProjectPublicationRecord = {
      ...sending,
      state: outcome.retryable ? 'approved_queued' : 'failed',
      lastError: outcome.error.slice(0, 512),
      updatedAt: doneIso,
    }
    await this.publicationsTable.put(failed.publicationId, failed)
    await this.appendAudit({
      tenantId: failed.tenantId,
      projectCode: failed.projectCode,
      publicationId: failed.publicationId,
      taskId: failed.taskId,
      revisionId: failed.revisionId,
      actorMemberId: failed.decidedByMemberId,
      actorPersonKey: failed.decidedByPersonKey,
      surface: 'system_dispatch',
      action: 'dispatch',
      outcome: 'failed',
      reasonCode: null,
      destinationChatId: failed.destinationChatId,
      platformMessageId: null,
    })
    return failed
  }

  /**
   * Recover an interrupted `sending` record after restart by marking it `uncertain` so no
   * ambiguous send is ever replayed blindly.
   *
   * @returns Number of in-flight `sending` records moved to `uncertain`.
   */
  recoverInterruptedDispatches(): Promise<number> {
    return this.serialized(async () => {
      const nowIso = this.now().toISOString()
      let count = 0
      for (const [, record] of this.publicationsTable.entries()) {
        if (record.state !== 'sending') continue
        const uncertain: CloudProjectPublicationRecord = {
          ...record,
          state: 'uncertain',
          lastError: 'Runtime restarted while outbound group publication was in flight; reconcile before retry',
          updatedAt: nowIso,
        }
        await this.publicationsTable.put(uncertain.publicationId, uncertain)
        count += 1
      }
      return count
    })
  }

  /**
   * Explicitly reconcile an `uncertain` delivery as an active designated project manager.
   *
   * @param device - Authenticated enrolled organization device of the designated manager.
   * @param input - Reconciliation outcome, reason, and optional confirmed `platformMessageId`.
   * @returns Reconciled durable publication record.
   */
  reconcileUncertainPublication(
    device: AuthenticatedOrgDevice,
    input: ReconcileProjectPublicationInput,
  ): Promise<{ readonly record: CloudProjectPublicationRecord }> {
    return this.serialized(async () => {
      const current = this.publicationsTable.get(input.publicationId)
      if (!current) {
        throw new CloudProjectPublicationError('PUBLICATION_NOT_FOUND', 404, `Publication '${input.publicationId}' was not found`)
      }
      if (current.state !== 'uncertain') {
        throw new CloudProjectPublicationError(
          'INVALID_STATE_TRANSITION',
          409,
          `Only 'uncertain' publications can be reconciled; got '${current.state}'`,
          current,
        )
      }
      const revision = this.deploymentStore.getRevision(current.revisionId)
      const route = this.deploymentStore.listBoundGroupRoutes().find(r => r.routeId === current.destinationRouteId)
      if (!revision || !route) {
        throw new CloudProjectPublicationError('DESTINATION_NOT_BOUND', 403, 'Published revision or bound route is unavailable', current)
      }
      const managerAuth = this.isMemberDesignatedManagerFor(device, current.projectCode, revision, route)
      if (!managerAuth.ok) {
        throw new CloudProjectPublicationError(managerAuth.code, 403, managerAuth.reason, current)
      }
      if (
        (input.expectedTaskId !== undefined && input.expectedTaskId !== current.taskId)
        || (input.expectedRevisionId !== undefined && input.expectedRevisionId !== current.revisionId)
        || (input.expectedDestinationChatId !== undefined && input.expectedDestinationChatId !== current.destinationChatId)
        || (input.expectedBindingDigest !== undefined && input.expectedBindingDigest !== current.bindingDigest)
        || (input.expectedSummarySha256 !== undefined && input.expectedSummarySha256 !== current.summarySha256)
        || (input.expectedArtifactId !== undefined && input.expectedArtifactId !== current.artifactId)
        || (input.expectedArtifactVersion !== undefined && input.expectedArtifactVersion !== current.artifactVersion)
        || (input.expectedArtifactSha256 !== undefined && input.expectedArtifactSha256 !== current.artifactSha256)
      ) {
        throw new CloudProjectPublicationError(
          'BINDING_MISMATCH',
          409,
          'Reconciliation payload does not match the exact pinned task, revision, content digest, or destination',
          current,
        )
      }
      const nowIso = this.now().toISOString()
      const settlement = {
        outcome: input.outcome,
        settledByMemberId: device.memberId,
        settledByPersonKey: managerAuth.personKey,
        settledAt: nowIso,
        reason: input.reason.trim().slice(0, 512) || 'Reconciled by designated manager',
        platformMessageId: input.platformMessageId?.trim() || null,
      } as const

      let updated: CloudProjectPublicationRecord
      if (input.outcome === 'confirmed_sent') {
        if (!settlement.platformMessageId) {
          throw new CloudProjectPublicationError(
            'SUMMARY_INVALID',
            400,
            'platformMessageId is required when settling as confirmed_sent',
            current,
          )
        }
        updated = {
          ...current,
          state: 'sent',
          sentAt: nowIso,
          platformMessageId: settlement.platformMessageId,
          settlement,
          lastError: null,
          updatedAt: nowIso,
        }
        if (updated.payloadKind === 'artifact_version' && updated.artifactId && updated.artifactVersion && updated.artifactSha256) {
          await this.artifactStore.markArtifactApprovedForGroup({
            artifactId: updated.artifactId,
            version: updated.artifactVersion,
            expectedSha256: updated.artifactSha256,
            groupChatId: updated.destinationChatId,
            publicationId: updated.publicationId,
            actorMemberId: device.memberId,
          })
        }
      } else if (input.outcome === 'confirmed_not_sent_retry') {
        updated = {
          ...current,
          state: 'approved_queued',
          settlement,
          lastError: null,
          updatedAt: nowIso,
        }
      } else {
        updated = {
          ...current,
          state: 'suppressed',
          settlement,
          lastError: settlement.reason,
          updatedAt: nowIso,
        }
      }
      await this.publicationsTable.put(updated.publicationId, updated)
      await this.appendAudit({
        tenantId: updated.tenantId,
        projectCode: updated.projectCode,
        publicationId: updated.publicationId,
        taskId: updated.taskId,
        revisionId: updated.revisionId,
        actorMemberId: device.memberId,
        actorPersonKey: managerAuth.personKey,
        surface: 'desktop_broker',
        action: 'reconcile',
        outcome: updated.state === 'sent' ? 'sent' : 'allowed',
        reasonCode: null,
        destinationChatId: updated.destinationChatId,
        platformMessageId: updated.platformMessageId,
      })
      return { record: updated }
    })
  }

  /**
   * List redacted project publication audit log entries newest-first.
   *
   * @returns Redacted audit entries.
   */
  listAuditEntries(): readonly ProjectPublicationAuditEntry[] {
    return [...this.auditLogTable.entries()]
      .map(([, value]) => value)
      .sort((a, b) => b.at.localeCompare(a.at))
  }

  private async appendAudit(entry: Omit<ProjectPublicationAuditEntry, 'id' | 'at'>): Promise<void> {
    const full: ProjectPublicationAuditEntry = {
      ...entry,
      id: randomUUID(),
      at: this.now().toISOString(),
    }
    await this.auditLogTable.put(full.id, full)
  }

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const next = this.serialTail.then(work, work)
    this.serialTail = next.then(() => undefined, () => undefined)
    return next
  }
}
