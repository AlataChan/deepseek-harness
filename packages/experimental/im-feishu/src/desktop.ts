/** Single-user desktop composition of the durable IM delivery services. */
import { OwnedCardChannel, type CardChannel, type CardGeneration, type CardConsumers } from './card-channel.ts'
export { CardConsumers, CardPublishRefusal, parseCardGeneration } from './card-channel.ts'
export type { CardChannel, CardChannelBinding, CardChannelService, CardConsumer, CardCallbackResult, CardGeneration } from './card-channel.ts'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { DingTalkTransport, type DingTalkTransportDependencies } from '@deepseek-ai/dsh-experimental-im-dingtalk'
import { IngressStorage, ingressDomainSpec, TenantReceiptStorage, tenantReceiptDomainSpec } from './storage.ts'
import { IngressService, type IngressConfig, type TenantIpcClientProvider } from './ingress.ts'
import { TenantRuntimeService } from './runtime-service.ts'
import { createTenantAgentSessionProvider } from './session-provider.ts'
import { DesktopImLease } from './desktop-lease.ts'
export { DesktopImLease } from './desktop-lease.ts'
export {
  RemoteParticipantRoomClient,
  participantRoomEndpointUrlSchema,
  participantRoomRemoteConfigSchema,
  sha256FingerprintSchema,
  type ParticipantRoomRemoteRawConfig,
  type ParticipantRoomRemoteConfig,
} from './participant-room-client.ts'
export {
  participantRoomChallengeSchema,
  participantRoomReadSchema,
  isParticipantRoomPort,
  type ParticipantRoomChallenge,
  type ParticipantRoomRead,
  type ParticipantRoomPort,
} from './participant-room-port.ts'
export {
  CLOUD_PUBLISH_PROTOCOL_VERSION,
  CLOUD_RELEASE_MANIFEST_VERSION,
  CLOUD_RELEASE_MANIFEST_V3,
  CLOUD_RELEASE_MANIFEST_V4,
  CLOUD_RELEASE_MANIFEST_V5,
  CLOUD_RELEASE_MANIFEST_V6,
  SUPPORTED_CLOUD_PUBLISH_PROTOCOL_VERSIONS,
  SUPPORTED_CLOUD_RELEASE_MANIFEST_VERSIONS,
  FULL_CLOUD_RELEASE_MANIFEST_VERSIONS,
  V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
  SUPPORTED_CLOUD_WORKFLOWS,
  cloudWorkflowDescriptorSchema,
  OPTIONAL_WEB_CAPABILITIES,
  optionalWebCapabilitySchema,
  optionalProjectToolSchema,
  capabilityAudienceSchema,
  cloudWebAudienceGrantsSchema,
  cloudSeatWebRestoreSchema,
  cloudSeatWebGrantsSchema,
  cloudSeatConnectorResourceGrantSchema,
  cloudSeatConnectorAudienceGrantsSchema,
  cloudSeatConnectorRestoreSchema,
  cloudSeatConnectorGrantsSchema,
  cloudProjectAudienceGrantsSchema,
  cloudSeatProjectRestoreSchema,
  cloudSeatProjectGrantsSchema,
  projectCapabilityDisableStateSchema,
  cloudProjectWorkspaceReadinessSchema,
  cloudPhaseDResourceSummarySchema,
  cloudPhaseDReadinessSchema,
  cloudWebProviderProbeSchema,
  cloudWebCapabilityReadinessSchema,
  cloudWebReadinessSnapshotSchema,
  capabilityDisableStateSchema,
  DEFAULT_CLOUD_RELEASE_LIMITS,
  cloudReleaseManifestSchema,
  linuxCapabilityInventorySchema,
  cloudReleaseValidationReportSchema,
  negotiateCloudPublishProtocol,
  isSafeRelativeReleasePath,
  validateModelCredentialRefFormat,
  detectForbiddenManifestFields,
  classifyLocalOnlyCapability,
  computeCloudReleaseManifestDigest,
  createLinuxCapabilityInventory,
  isCapabilityMaskedByDisable,
  seatRequestsOptionalWebGrants,
  manifestRequestsOptionalWebGrants,
  seatRequestsConnectorGrants,
  manifestRequestsConnectorGrants,
  seatRequestsProjectGrants,
  manifestRequestsProjectGrants,
  isUnrepresentableForLegacyV5Manifest,
  availableOptionalWebToolsFromReadiness,
  availableOptionalProjectToolsFromReadiness,
  resolveEffectiveSeatCapabilities,
  validateCloudReleaseManifest,
  deriveCloudReleaseFromLocalAuthoring,
  type OptionalWebCapability,
  type OptionalProjectTool,
  type CapabilityAudience,
  type CloudWebAudienceGrants,
  type CloudSeatWebGrants,
  type CloudSeatConnectorResourceGrant,
  type CloudSeatConnectorAudienceGrants,
  type CloudSeatConnectorGrants,
  type CloudProjectAudienceGrants,
  type CloudSeatProjectGrants,
  type ProjectCapabilityDisableState,
  type CloudProjectWorkspaceReadinessSnapshot,
  type CloudPhaseDReadinessSnapshot,
  type EffectiveSeatConnectorGrant,
  type CloudWebProviderProbe,
  type CloudWebCapabilityReadiness,
  type CloudWebReadinessSnapshot,
  type CapabilityDisableState,
  type EffectiveSeatCapabilityInput,
  type EffectiveSeatCapabilityResolution,
  type CloudReleaseIssueCode,
  type CloudReleaseIssue,
  type CloudModelRoute,
  type CloudSkillRequirement,
  type CloudAudiencePerson,
  type CloudReleaseFileEntry,
  type CloudReleaseSeat,
  type CloudDesiredAudience,
  type CloudReleaseDispatchTarget,
  type CloudReleaseManifest,
  type LinuxCapabilityInventory,
  type CloudReleaseValidationReport,
  type CloudWorkflowDescriptor,
  type AuthoredEmployeeProfileLike,
  type AuthoredTeamSeatLike,
  type AuthoredStandingTeamLike,
  type SeatPublishOverride,
  type DeriveCloudReleaseInput,
  type DerivedCloudRelease,
} from './cloud-release.ts'
export {
  isSupportedStandingTeamId,
  SUPPORTED_STANDING_TEAM_IDS,
  STANDING_TEAM_DEFINITIONS,
  type SupportedStandingTeamId,
} from './dispatch-target.ts'
export {
  RemoteResidentAdminClient,
  ResidentAdminClientError,
  residentAdminRemoteConfigSchema,
  publicWebReadinessResponseSchema,
  cloudCapabilityStatusResponseSchema,
  disableEmployeeCapabilityResponseSchema,
  type ResidentAdminRemoteRawConfig,
  type ResidentAdminRemoteConfig,
  type ResidentAdminInspectSnapshot,
  type PublicWebReadinessResponse,
  type CloudCapabilityStatusResponse,
  type DisableEmployeeCapabilityResponse,
} from './admin-client.ts'
export {
  artifactCollisionPolicySchema,
  ArtifactImportError,
  downloadAndImportCloudArtifact,
  type ArtifactCollisionPolicy,
  type CloudContinuationReference,
  type ArtifactImportErrorCode,
  type DownloadAndImportArtifactInput,
} from './artifact-import.ts'
export {
  artifactKindSchema,
  deriveArtifactSourceAudienceScope,
  publicArtifactVersionViewSchema,
  publicTaskAttachmentViewSchema,
  type ArtifactKind,
  type ArtifactDownloadChunkResult,
  type PublicArtifactVersionView,
  type PublicTaskAttachmentView,
} from './cloud-artifact-store.ts'
export {
  cloudProjectPublicationRecordSchema,
  projectPublicationActionProofSchema,
  projectPublicationApprovalSchema,
  projectPublicationStateSchema,
  projectPublicationDenialCodeSchema,
  type AuthorizedCloudTaskView,
  type CloudProjectPublicationRecord,
  type DecideProjectPublicationInput,
  type IssueProjectPublicationChallengeInput,
  type ProjectPublicationActionChallenge,
  type ProjectPublicationActionProof,
  type ProjectPublicationApprovalRecord,
  type ProjectPublicationDenialCode,
  type ProjectPublicationState,
  type ReconcileProjectPublicationInput,
  type SubmitProjectPublicationInput,
} from './cloud-project-publication.ts'
export {
  PROJECT_SCHEDULE_DISPATCHER_ID,
  PROJECT_AGENT_IDENTITY_ALLOWED_TOOLS,
  DEFAULT_PROJECT_SCHEDULE_BUDGET,
  cloudScheduleBudgetSchema,
  tenantScheduleCeilingsSchema,
  updateTenantScheduleCeilingsInputSchema,
  publicProjectAgentIdentityViewSchema,
  provisionProjectIdentityInputSchema,
  projectScheduleActionKindSchema,
  projectScheduleActionProofSchema,
  createProjectScheduleInputSchema,
  updateProjectScheduleInputSchema,
  cloudScheduleRecordSchema,
  cloudScheduleOccurrenceRecordSchema,
  computeProjectScheduleActionBindingDigest,
  computeScheduleRecipientFingerprint,
  type CloudScheduleBudget,
  type CloudScheduleBudgetInput,
  type TenantScheduleCeilingsRecord,
  type UpdateTenantScheduleCeilingsInput,
  type ProjectAgentIdentityEffectiveStatus,
  type PublicProjectAgentIdentityView,
  type ProvisionProjectIdentityInput,
  type ProjectScheduleActionKind,
  type ProjectScheduleActionProof,
  type CreateProjectScheduleInput,
  type UpdateProjectScheduleInput,
  type CloudScheduleRecord,
  type CloudScheduleOccurrenceRecord,
  type ReconcileCloudScheduleOccurrenceInput,
} from './cloud-schedule-service.ts'
export {
  PROJECT_MATERIAL_SEARCH_TOOL,
  SAVE_TASK_DELIVERABLE_TOOL,
  PROJECT_MATERIAL_TOOLS,
} from './project-material.ts'
export {
  APPROVED_STANDING_TEAM_TEMPLATES,
  cloudProjectPlanItemSchema,
  cloudProjectActivityRecordSchema,
  cloudProjectAssetRecordSchema,
  cloudProjectAssetUploadRecordSchema,
  cloudProjectAssignmentRecordSchema,
  cloudProjectRenewedApprovalRecordSchema,
  planMutationOpSchema,
  type ApprovedStandingTeamTemplate,
  type AuthorizedProjectMemberSummary,
  type CloudProjectPlanItem,
  type CloudProjectPlanState,
  type CloudProjectActivityRecord,
  type CloudProjectAssetRecord,
  type CloudProjectAssetUploadRecord,
  type CloudProjectAssignmentRecord,
  type CloudProjectRenewedApprovalRecord,
  type JoinedCloudProjectSummary,
  type PlanMutationOp,
} from './cloud-project-workspace.ts'
export {
  disclosureMetadataSchema,
  disclosureSourceOriginSchema,
  evaluateDisclosurePolicy,
  mergeDisclosureSourceOrigins,
  handoffDeliverableItemSchema,
  handoffCitationItemSchema,
  handoffExportPackageSchema,
  handoffAuditEntrySchema,
  type DisclosureDecision,
  type DisclosureDenialCode,
  type DisclosureEvaluationInput,
  type DisclosureMetadata,
  type DisclosureOrigin,
  type DisclosureRoute,
  type DisclosureSourceOrigin,
  type HandoffDeliverableItem,
  type HandoffCitationItem,
  type HandoffExportPackage,
  type HandoffAuditEntry,
} from './cloud-disclosure-handoff.ts'
export type {
  AuthorizedProjectKbHit,
  AuthorizedProjectKbReadResult,
  AuthorizedProjectKbRetrieveResult,
} from './project-kb-worker.ts'
export {
  audienceCapabilityDiffSchema,
  publicationCapabilityDiffsSchema,
  computeAudienceDigest,
  computeAudienceCapabilityDiffs,
  computePublicKeyFingerprint,
  generateDeviceKeyPair,
  orgMemberRecordSchema,
  publicationRequestRecordSchema,
  redactedOrgDeviceSchema,
  redactedOrgInvitationSchema,
  signDeviceProof,
  type AudienceCapabilityDiff,
  type PublicationCapabilityDiffs,
  type OrgMemberRecord,
  type PublicationRequestRecord,
  type RedactedOrgDevice,
  type RedactedOrgInvitation,
  type RequestNotificationRecord,
} from './cloud-org-schema.ts'
export type {
  ActiveDeploymentState,
  BoundFeishuGroupRoute,
  CloudAuditLogEntry,
  CloudFeishuListenerSnapshot,
  DeploymentRevisionRecord,
  ProjectPublishedTargetRecord,
  ProjectPublishedTargetView,
  RedactedGroupBindingChallenge,
  ReleasedFeishuAppRecord,
} from './cloud-deployment-store.ts'
export type { VerifiedPerson } from './person-identity.ts'
export type { NormalizedFeishuCardAction } from './feishu-normalizer.ts'
export type { FeishuEventDispatcherLike } from './feishu-transport.ts'
export {
  FeishuOutboundClient,
  FeishuOutboundError,
  FeishuAmbiguousTimeoutError,
  type FeishuOutboundConfig,
  type FeishuSendOpenIdTextRequest,
  type FeishuSendOpenIdTextResult,
  type FeishuBotInfoResult,
  type HttpFetchFn,
} from './feishu-outbound.ts'
import { FeishuTransport, type FeishuTransportDependencies } from './feishu-transport.ts'
import { FeishuReplySender, DingTalkReplySender } from './reply-senders.ts'
import { parseOperatorId, parseTargetTenantId } from './types.ts'
export type { IncomingImMessage } from './types.ts'
import type { IncomingImMessage } from './types.ts'

/** Regional brand selector for Feishu (China) or Lark (international). */
export type FeishuBrandDomain = 'feishu' | 'lark'

/** Official HTTPS OpenAPI origin accepted by FeishuTransport and FeishuOutboundClient. */
export type FeishuApiOrigin = 'https://open.feishu.cn' | 'https://open.larksuite.com'

/**
 * Map a Feishu or Lark regional brand to its official HTTPS OpenAPI origin.
 * @param domain - Regional brand selector; defaults to `'feishu'`.
 * @returns Official HTTPS origin (`https://open.feishu.cn` or `https://open.larksuite.com`).
 */
export function toFeishuApiOrigin(domain?: FeishuBrandDomain): FeishuApiOrigin {
  return domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn'
}

/** Unambiguous 32-character alphabet used for local desktop guided pairing challenge codes. */
export const DESKTOP_IM_PAIRING_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

const DESKTOP_IM_PAIRING_CODE_PATTERN = /^OCTOPUS(?:-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}){4}$/

/**
 * Check whether an inbound message text matches the exact reserved local desktop guided pairing code format.
 * Local desktop runtimes retire these messages so delayed or replayed pairing frames never trigger Agent tasks.
 * @param text - Normalized inbound message text.
 * @returns True only when the trimmed text is an exact reserved local pairing challenge code.
 */
export function isDesktopImPairingCodeMessage(text: string): boolean {
  return DESKTOP_IM_PAIRING_CODE_PATTERN.test(text.trim())
}

/** Fixed desktop operator identity; remote messages cannot select execution settings. */
export interface DesktopImRuntimeConfig {
  provider: 'feishu' | 'dingtalk'
  /** Optional Feishu/Lark regional brand; defaults to `'feishu'`. */
  feishuDomain?: FeishuBrandDomain | undefined
  appId: string
  appSecret: string
  tenantId: string
  chatId: string
  senderId: string
  cwd: string
  modelSelection: { provider: string; model: string }
  stateDirectory: string
  dispatchIntervalMs: number
  shutdownTimeoutMs: number
  ingress: IngressConfig
  maxReconciliationEvents: number
}

/** Resource owner returned before platform connection starts. */
export interface DesktopImRuntime {
  /** Interactive cards on this exact Feishu connection generation. */
  readonly cards?: CardChannel

  /** Authenticate and connect; returns only after the channel verifies readiness. */
  start(): Promise<void>
  /** Read live transport connectivity, including SDK reconnection. */
  isConnected(): boolean
  /** Report whether at least one authorized inbound owner message has been admitted. */
  hasVerifiedInbound?(): boolean
  /** Report retained failed or uncertain work requiring local operator attention. */
  hasDeliveryFailure(): boolean
  /** Close admission, cancel owned Agents and release storage after quiescence. */
  close(): Promise<void>
}

/** Channel test dependencies; production leaves both absent. */
export interface DesktopImTransportDependencies {
  feishu?: FeishuTransportDependencies
  dingtalk?: DingTalkTransportDependencies
}

/**
 * Compose one desktop-user connection, with exact operator authorization and durable replay protection.
 * @param ctx - Desktop Host with Agents, persistence and storage.
 * @param config - Locally selected execution settings and credential.
 * @param onFailure - Receives a redacted operational failure notification.
 * @param dependencies - Owner-local platform fixtures; omitted in production.
 * @param cardOwner - Optional generic consumer registry and durable authorization generation.
 * @returns Owned resources, including cleanup for a failed start.
 */
export async function createDesktopImRuntime(ctx: Context, config: DesktopImRuntimeConfig,
  onFailure: () => void, dependencies: DesktopImTransportDependencies = {},
  cardOwner?: { generation: CardGeneration; consumers: CardConsumers }): Promise<DesktopImRuntime> {
  await mkdir(config.stateDirectory, { recursive: true, mode: 0o700 })
  const lease = DesktopImLease.acquire(config.stateDirectory)
  let sqlite: SqliteStorageBackend | undefined
  let facility: DomainFacility | undefined
  let unregister: (() => void) | undefined
  let ingress: IngressService | undefined
  let runtime: TenantRuntimeService | undefined
  let agentProvider: Awaited<ReturnType<typeof createTenantAgentSessionProvider>> | undefined
  let transport: FeishuTransport | DingTalkTransport | undefined
  let cards: OwnedCardChannel | undefined
  let pump: Promise<void> | undefined
  const lifetime = new AbortController()
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => {
    if (closing) return closing
    lifetime.abort()
    closing = (async () => {
      await cards?.close()
      const results = await Promise.allSettled([
        transport?.close(), ingress?.close(), runtime?.handleClientDisconnected(), pump,
      ])
      const failed = results.find(result => result.status === 'rejected')
      // Retain database ownership if delivery work could still be writing.
      if (failed?.status === 'rejected') throw new Error('Desktop IM did not become quiescent', { cause: failed.reason })
      await agentProvider?.dispose()
      await facility?.closeAll()
      await sqlite?.close()
      unregister?.()
      lease.release()
    })()
    return closing
  }
  try {
    sqlite = new SqliteStorageBackend({ path: join(config.stateDirectory, 'delivery.sqlite'), journalMode: 'wal' })
    const backend = `sqlite:desktop-im:${config.provider}`
    unregister = ctx.storage.backend.register(backend, sqlite)
    facility = new DomainFacility(ctx, { backend, routes: {} })
    const inbox = new IngressStorage(await facility.open(ingressDomainSpec))
    const receipts = new TenantReceiptStorage(await facility.open(tenantReceiptDomainSpec))
    agentProvider = await createTenantAgentSessionProvider(ctx, facility, {
      cwd: config.cwd, modelSelection: config.modelSelection, maxReconciliationEvents: config.maxReconciliationEvents,
    })
    const tenantId = parseTargetTenantId(`desktop-${config.provider}`)
    const operatorId = parseOperatorId('desktop-operator')
    const ownedRuntime = new TenantRuntimeService({ tenantId, operatorIds: [operatorId],
      shutdownTimeoutMs: config.shutdownTimeoutMs, maxActiveDeliveries: 1 }, receipts, agentProvider)
    runtime = ownedRuntime
    const clientProvider: TenantIpcClientProvider = {
      getClient(target) {
        if (target !== tenantId) throw new Error('Foreign desktop IM runtime')
        return Promise.resolve({
          submitDelivery: params => ownedRuntime.handleSubmitDelivery({ ...params, id: randomUUID(), type: 'submit_delivery' }),
          getDelivery: (deliveryKey, sessionId) => ownedRuntime.handleGetDelivery({ id: randomUUID(), type: 'get_delivery', deliveryKey, sessionId }),
          cancelDelivery: deliveryKey => ownedRuntime.handleCancelDelivery({ id: randomUUID(), type: 'cancel_delivery', deliveryKey }),
        })
      },
    }
    const identity = [config.provider, config.appId, config.tenantId, config.chatId, config.senderId]
    for (const previous of inbox.listBindings()) {
      if (previous.bindingKey !== JSON.stringify(identity) && previous.revokedAt === null) await inbox.revokeBinding(previous.bindingKey)
    }
    await inbox.putBinding({ bindingKey: JSON.stringify(identity), operatorId, targetTenantId: tenantId,
      provider: config.provider, appId: config.appId, tenantId: config.tenantId, chatId: config.chatId,
      senderId: config.senderId, authorizedAt: new Date().toISOString(), revokedAt: null })
    let verifiedInbound = false
    const acceptor = { handleIncomingMessage: async (event: IncomingImMessage) => {
      if (lifetime.signal.aborted || !ingress) throw new Error('Desktop IM is closed')
      if (isDesktopImPairingCodeMessage(event.text)) {
        return {
          deliveryKey: 'pairing-retired',
          requestId: 'pairing-retired',
          duplicate: true,
        }
      }
      const admitted = await ingress.handleIncomingMessage(event)
      verifiedInbound = true
      return admitted
    } }
    if (config.provider === 'feishu') {
      const cardAcceptor = cardOwner === undefined ? undefined : {
        handleCardAction: (action: import('./feishu-normalizer.ts').NormalizedFeishuCardAction) => {
          if (cards === undefined) return Promise.resolve({ success: false })
          return cards.handleCardAction(action)
        },
      }
      const channel = new FeishuTransport(
        { appId: config.appId, appSecret: config.appSecret, domain: toFeishuApiOrigin(config.feishuDomain) },
        acceptor,
        cardAcceptor,
        dependencies.feishu,
      )
      if (cardOwner !== undefined) cards = new OwnedCardChannel({ appId: config.appId, tenantId: config.tenantId,
        chatId: config.chatId, operatorId: config.senderId, workspace: config.cwd, generation: cardOwner.generation },
      cardOwner.consumers, card => channel.sendInteractiveCard(config.chatId, card), config.ingress.maxReplyBytes)
      transport = channel
      ingress = new IngressService(config.ingress, inbox,
        clientProvider, new FeishuReplySender(channel))
    } else {
      const channel = new DingTalkTransport({ clientId: config.appId, clientSecret: config.appSecret,
        expectedCorpId: config.tenantId }, acceptor, dependencies.dingtalk)
      transport = channel
      ingress = new IngressService(config.ingress, inbox,
        clientProvider, new DingTalkReplySender(channel))
    }
    const ownedTransport = transport
    const ownedIngress = ingress
    return { close, ...(cards === undefined ? {} : { cards }), isConnected: () => !lifetime.signal.aborted && ownedTransport.isConnected(),
      hasVerifiedInbound: () => !lifetime.signal.aborted && verifiedInbound,
      hasDeliveryFailure: () => inbox.listDeliveries().some(record =>
        record.status === 'failed' || record.status === 'unknown' || record.outboxStatus === 'failed' || record.outboxStatus === 'unknown'),
      async start() {
        lifetime.signal.throwIfAborted()
        await ownedTransport.start()
        lifetime.signal.throwIfAborted()
        pump = (async () => {
          while (!lifetime.signal.aborted) {
            await ownedIngress.dispatchPending()
            await delay(config.dispatchIntervalMs, undefined, { signal: lifetime.signal })
          }
        })().catch((error: unknown) => {
          if (!lifetime.signal.aborted) { lifetime.abort(error); onFailure() }
        })
        // The owner observes failures through its status and awaits the pump at close.
        void pump.catch(() => undefined)
      } }
  } catch (error) {
    try { await close() } catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Desktop IM startup cleanup failed') }
    throw error
  }
}

/**
 * Connect only the official channel transport; incoming events are definitively rejected.
 * @param provider - Platform being configured.
 * @param appId - Application identifier.
 * @param appSecret - Credential resolved by the Host.
 * @param tenantId - Organization used by DingTalk's event filter.
 * @param dependencies - Optional test transport dependencies; omitted in production.
 * @param feishuDomain - Optional Feishu/Lark regional brand; defaults to `'feishu'`.
 * @returns Probe resources that must be closed after start, including on failure.
 */
export function createDesktopImProbe(
  provider: 'feishu' | 'dingtalk',
  appId: string,
  appSecret: string,
  tenantId: string,
  dependencies: DesktopImTransportDependencies = {},
  feishuDomain?: FeishuBrandDomain,
): DesktopImRuntime {
  const reject = { handleIncomingMessage: () => Promise.reject(new Error('Connection test does not admit messages')) }
  const transport = provider === 'feishu'
    ? new FeishuTransport(
      { appId, appSecret, domain: toFeishuApiOrigin(feishuDomain), autoReconnect: false },
      reject,
      undefined,
      dependencies.feishu,
    )
    : new DingTalkTransport(
      { clientId: appId, clientSecret: appSecret, expectedCorpId: tenantId, autoReconnect: false },
      reject,
      dependencies.dingtalk,
    )
  return { start: () => transport.start(), close: () => transport.close(),
    isConnected: () => transport.isConnected(), hasDeliveryFailure: () => false }
}

/**
 * Connect a temporary authenticated channel transport strictly for local guided pairing.
 * Uses the real platform normalizers with no ingress database, no Agent loop, no card channel,
 * and no outbound reply capability.
 * @param provider - Platform being paired.
 * @param appId - Application identifier under pairing.
 * @param appSecret - Credential verified for this pairing attempt.
 * @param onMessage - Receives normalized inbound human private-chat events for in-memory challenge matching.
 * @param dependencies - Optional test transport dependencies; omitted in production.
 * @param feishuDomain - Optional Feishu/Lark regional brand; defaults to `'feishu'`.
 * @returns Transient transport owner that must be closed on match, expiry, cancel, or failure.
 */
export function createDesktopImPairingTransport(
  provider: 'feishu' | 'dingtalk',
  appId: string,
  appSecret: string,
  onMessage: (event: IncomingImMessage) => void,
  dependencies: DesktopImTransportDependencies = {},
  feishuDomain?: FeishuBrandDomain,
): DesktopImRuntime {
  const pairingAcceptor = {
    handleIncomingMessage(event: IncomingImMessage) {
      onMessage(event)
      return Promise.resolve({
        deliveryKey: 'pairing-only',
        requestId: 'pairing-only',
        duplicate: false,
      })
    },
  }
  const transport = provider === 'feishu'
    ? new FeishuTransport(
      { appId, appSecret, domain: toFeishuApiOrigin(feishuDomain), autoReconnect: false },
      pairingAcceptor,
      undefined,
      dependencies.feishu,
    )
    : new DingTalkTransport(
      { clientId: appId, clientSecret: appSecret, autoReconnect: false },
      pairingAcceptor,
      dependencies.dingtalk,
    )
  return {
    start: () => transport.start(),
    close: () => transport.close(),
    isConnected: () => transport.isConnected(),
    hasDeliveryFailure: () => false,
  }
}
