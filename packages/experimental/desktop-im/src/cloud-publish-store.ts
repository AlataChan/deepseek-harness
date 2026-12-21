/**
 * Desktop Host store for Linux resident administration enrollment, real local
 * employee/standing-team release manifest derivation, desktop preflight,
 * independent Linux validation, staged promotion/rollback, and Feishu listener
 * ownership transfer & guided group binding.
 *
 * Non-secret endpoint and transfer metadata live in `resident-admin.json` (`0o600`);
 * the revocable tenant admin bearer credential lives strictly in Desktop Host credentials.
 *
 * @module @deepseek-ai/dsh-experimental-desktop-im/cloud-publish-store
 */

import { memberEndpointSchema, type MemberEndpoint } from './member-invitation.ts'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import {
  classifyLocalOnlyCapability,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  disclosureMetadataSchema,
  downloadAndImportCloudArtifact,
  evaluateDisclosurePolicy,
  generateDeviceKeyPair,
  isSafeRelativeReleasePath,
  isSupportedStandingTeamId,
  linuxCapabilityInventorySchema,
  mergeDisclosureSourceOrigins,
  RemoteResidentAdminClient,
  ResidentAdminClientError,
  seatRequestsConnectorGrants,
  seatRequestsOptionalWebGrants,
  signDeviceProof,
  type AuthoredEmployeeProfileLike,
  type AuthoredStandingTeamLike,
  type AuthoredTeamSeatLike,
  type CapabilityDisableState,
  type CloudPhaseDReadinessSnapshot,
  type CloudReleaseManifest,
  type CloudReleaseValidationReport,
  type CloudWebReadinessSnapshot,
  type CloudWorkflowDescriptor,
  type DerivedCloudRelease,
  type DisclosureMetadata,
  type DisclosureSourceOrigin,
  type LinuxCapabilityInventory,
  type ProjectScheduleActionKind,
} from '@deepseek-ai/dsh-experimental-im-feishu/desktop'
import type {
  CloudAudienceScope,
  CloudProjectScheduleActionKind,
  CloudProjectScheduleBrokerPrepared,
  LocalDisclosureEvidence,
} from '@deepseek-ai/dsh-experimental-project-workspace'
import {
  cloudActivateInputSchema,
  cloudArtifactImportInputSchema,
  cloudAuthorizedTaskClientSchema,
  cloudClarificationAnswerResultClientSchema,
  cloudClarificationClientSchema,
  cloudContinuationLinkInputSchema,
  cloudContinuationRecordClientSchema,
  cloudContinuationReferenceClientSchema,
  cloudDingTalkOrgStatusClientSchema,
  cloudFirstAdminBeginInputSchema,
  cloudGroupBindingBeginInputSchema,
  cloudGroupBindingConfirmInputSchema,
  cloudInviteClaimInputSchema,
  cloudInviteInspectInputSchema,
  cloudPhaseCReadinessClientSchema,
  cloudPhaseDReadinessClientSchema,
  cloudConnectorPreviewClientSchema,
  cloudConnectorResourceClientSchema,
  cloudConnectorWriteBrokerContextSchema,
  cloudConnectorWriteBrokerPrepareInputSchema,
  cloudConnectorWriteClientSchema,
  cloudConnectorWritePrepareInputSchema,
  cloudPreflightInputSchema,
  type CloudPhaseDReadinessClient,
  type CloudConnectorPreviewClient,
  type CloudConnectorResourceClient,
  type CloudConnectorWriteBrokerContext,
  type CloudConnectorWriteBrokerPrepareInput,
  type CloudConnectorWriteClient,
  type CloudConnectorWritePrepareInput,
  cloudProjectPublicationBrokerPrepareInputSchema,
  cloudProjectPublicationRequestInputSchema,
  cloudPublicationRequestSubmitInputSchema,
  cloudPublishDraftSchema,
  cloudRollbackInputSchema,
  cloudSaveFirstAdminDeviceInputSchema,
  cloudScheduleClientSchema,
  cloudScheduleOccurrenceClientSchema,
  cloudStageInputSchema,
  residentAdminEndpointInputSchema,
  residentAdminEndpointUrlClientSchema,
  residentAdminEnrollInputSchema,
  residentAdminSha256ClientSchema,
  type CloudActivateInput,
  type CloudActivateResult,
  type CloudAdminChallengeBeginResult,
  type CloudArtifactImportInput,
  type CloudArtifactImportResult,
  type CloudArtifactVersionClient,
  type CloudAuthorizedTaskClient,
  type CloudCapabilityStatusClient,
  type CloudClarificationAnswerResultClient,
  type CloudClarificationClient,
  type CloudContinuationLinkInput,
  type CloudContinuationRecordClient,
  type CloudDingTalkOrgStatusClient,
  type CloudFirstAdminBeginInput,
  type CloudFirstAdminBeginResult,
  type CloudGroupBindingBeginInput,
  type CloudGroupBindingBeginResult,
  type CloudGroupBindingConfirmInput,
  type CloudGroupBindingConfirmResult,
  type CloudInspectResult,
  type CloudInviteClaimInput,
  type CloudInviteClaimResult,
  type CloudInviteInspectInput,
  type CloudInviteInspectResult,
  type CloudOrgConnectionSummary,
  type CloudPhaseCReadinessClient,
  type CloudPreflightInput,
  type CloudPreflightResult,
  type CloudScheduleClient,
  type CloudScheduleOccurrenceClient,
  type CloudProjectPublicationBrokerContext,
  type CloudProjectPublicationBrokerPrepareInput,
  type CloudProjectPublicationRecordClient,
  type CloudProjectPublicationRequestInput,
  type CloudProjectPublicationStateClient,
  type CloudPublicationInboxResult,
  type CloudPublicationRequestClient,
  type CloudPublicationRequestSubmitInput,
  type CloudPublicationRequestSubmitResult,
  type CloudPublishDraft,
  type CloudReleaseOwnershipResult,
  type CloudReviewedFileEvidence,
  type CloudRollbackInput,
  type CloudSaveFirstAdminDeviceInput,
  type CloudStageInput,
  type CloudStageResult,
  type PublishCandidate,
  type ResidentAdminEndpointInput,
  type ResidentAdminEnrollInput,
  type ResidentAdminStatus,
  type WorkspaceReleaseFileCandidate,
  type WorkspaceReleaseFileListResult,
} from './cloud-publish-schema.ts'
import {
  sharedEmployeeCatalogSchema, sharedEmployeePublishResultSchema, sharedEmployeeChatSchema, sharedEmployeeChatsSchema,
  readSharedEmployeeChatSchema, sendSharedEmployeeMessageSchema, type ReadSharedEmployeeChat, type SendSharedEmployeeMessage,
} from './shared-employee-schema.ts'
import type { ImSnapshot } from './schema.ts'

/** Structural subset of `@deepseek-ai/dsh-experimental-assistant-registry` read on the Desktop Host. */
export interface DesktopAssistantRegistryLike {
  listProfiles(includeArchived?: boolean): Promise<readonly AuthoredEmployeeProfileLike[]>
  getProfile(id: string): Promise<AuthoredEmployeeProfileLike | undefined>
  listTeams(includeArchived?: boolean): Promise<readonly AuthoredStandingTeamLike[]>
  getTeam(id: string): Promise<AuthoredStandingTeamLike | undefined>
  listSeats(teamId: string): Promise<readonly AuthoredTeamSeatLike[]>
}

/** Structural runtime type guard for the optional `ctx.assistants` service.
 * @param value - Value retrieved from `ctx.get('assistants')`.
 * @returns True when `value` exposes the authored employee and standing-team query methods.
 */
export function isDesktopAssistantRegistry(value: unknown): value is DesktopAssistantRegistryLike {
  return typeof value === 'object' && value !== null
    && 'listProfiles' in value && typeof value.listProfiles === 'function'
    && 'getProfile' in value && typeof value.getProfile === 'function'
    && 'listTeams' in value && typeof value.listTeams === 'function'
    && 'getTeam' in value && typeof value.getTeam === 'function'
    && 'listSeats' in value && typeof value.listSeats === 'function'
}

/** Host callbacks supplied by `DesktopIm` to `CloudPublishStore`. */
export interface CloudPublishStoreOwner {
  getAdminToken(this: void): Promise<string | undefined>
  setAdminToken(this: void, token: string): Promise<void>
  clearAdminToken(this: void): Promise<void>
  /** Optional v2 member device credential callbacks (never store SSH AdminSession tokens). */
  getOrgDeviceToken?(this: void): Promise<string | undefined>
  setOrgDeviceToken?(this: void, token: string): Promise<void>
  clearOrgDeviceToken?(this: void): Promise<void>
  getOrgDevicePrivateKey?(this: void): Promise<string | undefined>
  setOrgDevicePrivateKey?(this: void, privateKeyPem: string): Promise<void>
  clearOrgDevicePrivateKey?(this: void): Promise<void>
  getPendingEnrollmentPrivateKey?(this: void): Promise<string | undefined>
  setPendingEnrollmentPrivateKey?(this: void, privateKeyPem: string): Promise<void>
  clearPendingEnrollmentPrivateKey?(this: void): Promise<void>
  getAssistants(this: void): DesktopAssistantRegistryLike | undefined
  listLocalProviders(this: void): readonly string[]
  getLocalFeishuSnapshot(this: void): Promise<ImSnapshot>
  disableLocalFeishu(this: void): Promise<ImSnapshot>
  cancelLocalFeishuPairing(this: void): Promise<ImSnapshot>
  verifyLocalSessionExists?(this: void, sessionId: string): Promise<boolean>
  inspectLocalDisclosureEvidence?(this: void, request: {
    readonly workspacePath: string
    readonly files: readonly { readonly relativePath: string; readonly sha256: string }[]
  }): Promise<LocalDisclosureEvidence>
}

const storedTransferIntentSchema = z.object({
  recordedAt: z.iso.datetime(),
  localStoppedConfirmedAt: z.iso.datetime().nullable(),
}).strict()

const storedOrgMemberSchema = z.object({
  nativeAdminDevice: z.literal(true).optional(),
  memberId: z.string().min(1),
  displayName: z.string().min(1),
  role: z.enum(['member', 'admin']),
  authorizedProjects: z.array(z.string().min(1)),
  deviceId: z.uuid(),
  deviceLabel: z.string().min(1),
  publicKeyFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
}).strict()

const storedPendingEnrollmentSchema = z.object({
  kind: z.enum(['member', 'first_admin']),
  enrollmentId: z.uuid(),
  tenantId: z.string().min(1),
  organizationName: z.string().min(1),
  intendedMemberId: z.string().min(1),
  intendedDisplayName: z.string().min(1),
  deviceId: z.uuid(),
  deviceLabel: z.string().min(1),
  publicKeyFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  verificationCode: z.string().min(1),
  proofChallenge: z.string().min(16),
  expiresAt: z.string(),
}).strict()

const storedCloudContinuationSchema = cloudContinuationReferenceClientSchema.extend({
  continuationId: z.uuid(),
  localWorkspaceId: z.string().min(1).nullable().default(null),
  localSessionId: z.string().min(1).nullable().default(null),
  localSessionTitle: z.string().min(1).nullable().default(null),
  localLinkedAt: z.string().nullable().default(null),
}).strict()

type StoredCloudContinuation = z.infer<typeof storedCloudContinuationSchema>

const MAX_STORED_CLOUD_CONTINUATIONS = 100

const storedResidentAdminSchema = z.object({
  schemaVersion: z.union([z.literal(1), z.literal(2)]),
  endpointUrl: residentAdminEndpointUrlClientSchema.optional(),
  caCertPem: z.string().min(1).optional(),
  serverCertSha256: residentAdminSha256ClientSchema.optional(),
  timeoutMs: z.number().int().positive().max(60_000).optional(),
  tenantId: z.string().min(1).optional(),
  organizationName: z.string().min(1).optional(),
  tokenId: z.uuid().optional(),
  negotiatedProtocolVersion: z.number().int().positive().optional(),
  lastCapabilities: linuxCapabilityInventorySchema.optional(),
  orgMember: storedOrgMemberSchema.optional(),
  pendingEnrollment: storedPendingEnrollmentSchema.optional(),
  draft: cloudPublishDraftSchema.optional(),
  transferredApps: z.record(z.string().min(1), storedTransferIntentSchema).default({}),
  continuations: z.array(storedCloudContinuationSchema).default([]),
}).strict()

type StoredResidentAdmin = z.infer<typeof storedResidentAdminSchema>

/**
 * Serialized owner of Desktop cloud publishing state, TLS 1.3 Linux administration,
 * real authored entity preflight, and Feishu listener ownership transfer.
 */
export class CloudPublishStore {
  private state: StoredResidentAdmin = { schemaVersion: 1, transferredApps: {}, continuations: [] }
  private client: RemoteResidentAdminClient | undefined
  private tail: Promise<unknown> = Promise.resolve()
  private disposed = false

  /**
   * @param directory - Private desktop IM settings directory.
   * @param owner - Credential storage, assistant catalog reader, and local Feishu controller callbacks.
   */
  constructor(
    private readonly directory: string,
    private readonly owner: CloudPublishStoreOwner,
  ) {}

  /**
   * Load persisted non-secret resident admin metadata and rebuild the pinned TLS 1.3 client if configured.
   *
   * @returns Completion once persisted metadata is restored.
   */
  load(): Promise<void> {
    return this.mutate(async () => {
      let text: string
      try {
        text = await readFile(this.file(), 'utf8')
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
        throw error
      }
      this.state = storedResidentAdminSchema.parse(JSON.parse(text))
      this.rebuildClient()
    })
  }

  /**
   * Read non-secret resident admin status, server capability snapshot, and local Feishu App ID ownership.
   *
   * @returns Redacted status safe for the Desktop UI.
   */
  getStatus(): Promise<ResidentAdminStatus> {
    return this.mutate(() => this.snapshotStatusLocked())
  }

  /**
   * Configure or replace the pinned Linux resident admin TLS 1.3 endpoint.
   * Changing endpoint or certificate pin clears stale admin credentials and enrollment state.
   *
   * @param rawInput - HTTPS endpoint URL and optional CA PEM / leaf SHA-256 fingerprint pin.
   * @returns Updated non-secret resident admin status.
   */
  configureEndpoint(rawInput: ResidentAdminEndpointInput): Promise<ResidentAdminStatus> {
    return this.mutate(async () => {
      const input = residentAdminEndpointInputSchema.parse(rawInput)
      const changed = this.state.endpointUrl !== input.endpointUrl
        || this.state.caCertPem !== input.caCertPem
        || this.state.serverCertSha256 !== input.serverCertSha256
      if (changed) {
        await this.owner.clearAdminToken()
        await this.clearOrgDeviceSecretsLocked()
      }
      this.state = {
        schemaVersion: 2,
        endpointUrl: input.endpointUrl,
        ...(input.caCertPem !== undefined ? { caCertPem: input.caCertPem } : {}),
        ...(input.serverCertSha256 !== undefined ? { serverCertSha256: input.serverCertSha256 } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(!changed && this.state.tenantId !== undefined ? { tenantId: this.state.tenantId } : {}),
        ...(!changed && this.state.organizationName !== undefined ? { organizationName: this.state.organizationName } : {}),
        ...(!changed && this.state.tokenId !== undefined ? { tokenId: this.state.tokenId } : {}),
        ...(!changed && this.state.negotiatedProtocolVersion !== undefined
          ? { negotiatedProtocolVersion: this.state.negotiatedProtocolVersion }
          : {}),
        ...(!changed && this.state.lastCapabilities !== undefined
          ? { lastCapabilities: this.state.lastCapabilities }
          : {}),
        ...(!changed && this.state.orgMember !== undefined ? { orgMember: this.state.orgMember } : {}),
        ...(!changed && this.state.pendingEnrollment !== undefined ? { pendingEnrollment: this.state.pendingEnrollment } : {}),
        ...(this.state.draft !== undefined ? { draft: this.state.draft } : {}),
        transferredApps: { ...this.state.transferredApps },
        continuations: [...this.state.continuations],
      }
      this.rebuildClient()
      await this.persist()
      return this.snapshotStatusLocked()
    })
  }

  /**
   * Verify the pinned Linux TLS 1.3 server and negotiate protocol version and capabilities
   * before sending any bootstrap secret.
   *
   * @returns Negotiated protocol version, live Linux capabilities, and updated status.
   */
  probeServer(): Promise<{
    readonly protocolVersion: number
    readonly capabilities: LinuxCapabilityInventory
    readonly status: ResidentAdminStatus
  }> {
    return this.mutate(async () => {
      const client = this.requireClient()
      const probed = await this.callAdmin(() => client.probeCapabilities())
      this.state = {
        ...this.state,
        tenantId: probed.capabilities.tenantId,
        negotiatedProtocolVersion: probed.protocolVersion,
        lastCapabilities: probed.capabilities,
      }
      await this.persist()
      return {
        protocolVersion: probed.protocolVersion,
        capabilities: probed.capabilities,
        status: await this.snapshotStatusLocked(),
      }
    })
  }

  /**
   * Verify server pin, negotiate protocol and capabilities, exchange the expiring single-use bootstrap secret
   * for a revocable tenant-scoped admin token, and store that token strictly in Desktop Host credentials.
   *
   * @param rawInput - Single-use bootstrap secret and optional desktop label.
   * @returns Updated non-secret resident admin status (never includes the bearer token).
   */
  enroll(rawInput: ResidentAdminEnrollInput): Promise<ResidentAdminStatus> {
    return this.mutate(async () => {
      const input = residentAdminEnrollInputSchema.parse(rawInput)
      const client = this.requireClient()
      const enrolled = await this.callAdmin(() => client.enroll({
        bootstrapSecret: input.bootstrapSecret,
        ...(input.label !== undefined ? { label: input.label } : {}),
      }))
      await this.owner.setAdminToken(enrolled.adminToken)
      this.state = {
        ...this.state,
        tenantId: enrolled.tenantId,
        tokenId: enrolled.tokenId,
        negotiatedProtocolVersion: enrolled.protocolVersion,
        lastCapabilities: enrolled.capabilities,
      }
      await this.persist()
      return this.snapshotStatusLocked()
    })
  }

  /**
   * Rotate the enrolled admin credential on the Linux service and replace the stored desktop credential.
   *
   * @param label - Optional replacement token label.
   * @returns Updated non-secret status carrying the new `tokenId`.
   */
  rotateToken(label?: string): Promise<ResidentAdminStatus> {
    return this.mutate(async () => {
      const { client, token } = await this.requireEnrolledClient()
      const rotated = await this.callAdmin(() => client.rotateToken(token, label))
      await this.owner.setAdminToken(rotated.adminToken)
      this.state = {
        ...this.state,
        tokenId: rotated.tokenId,
      }
      await this.persist()
      return this.snapshotStatusLocked()
    })
  }

  /**
   * Discover real locally authored employees and standing teams from `ctx.assistants`
   * with per-seat local-only dependency hints and standing-team roster compatibility.
   *
   * @returns Publishable and inspectable local candidates.
   */
  listPublishCandidates(): Promise<readonly PublishCandidate[]> {
    return this.mutate(async () => {
      const registry = this.owner.getAssistants()
      if (!registry) return []
      const [profiles, teams] = await Promise.all([
        registry.listProfiles(false),
        registry.listTeams(false),
      ])
      const activeProfiles = profiles.filter(profile => profile.deletedAt === undefined && profile.archivedAt === undefined)
      const profileMap = new Map(activeProfiles.map(profile => [profile.id, profile]))
      const candidates: PublishCandidate[] = []

      for (const profile of activeProfiles) {
        const localDeps = collectLocalOnlyDeps(profile.capabilities)
        candidates.push({
          kind: 'employee',
          id: profile.id,
          name: profile.name,
          description: profile.responsibility,
          revision: profile.revision,
          rosterTemplate: null,
          rosterSupported: true,
          seatCount: 1,
          seats: [{
            seatId: 'lead',
            name: profile.name,
            role: 'lead',
            responsibility: profile.responsibility,
            modelRoute: profile.defaultModel ?? null,
            hasLocalOnlyCapabilities: localDeps.length > 0,
            localOnlyDependencies: localDeps,
          }],
        })
      }

      for (const team of teams) {
        if (team.deletedAt !== undefined || team.archivedAt !== undefined) continue
        const allSeats = await registry.listSeats(team.id)
        const activeSeats = allSeats.filter(seat => seat.retiredAt === undefined)
        const coordSeat = activeSeats.find(seat => seat.role === 'coordinator')
        const coordProfile = profileMap.get(team.coordinatorProfileId)
        const rosterTemplate = team.templateOrigin ?? 'custom'
        const rosterSupported = isSupportedStandingTeamId(rosterTemplate)
        const seatItems: PublishCandidate['seats'] = []

        const coordLocalDeps = Array.from(new Set([
          ...collectLocalOnlyDeps(team.capabilities),
          ...collectLocalOnlyDeps(coordSeat?.capabilities),
          ...collectLocalOnlyDeps(coordProfile?.capabilities),
        ]))
        seatItems.push({
          seatId: 'lead',
          name: coordSeat?.name ?? coordProfile?.name ?? `${team.name} Lead`,
          role: 'lead',
          responsibility: coordSeat?.duty ?? coordProfile?.responsibility ?? team.description ?? team.name,
          modelRoute: coordSeat?.modelOverride ?? coordProfile?.defaultModel ?? null,
          hasLocalOnlyCapabilities: coordLocalDeps.length > 0,
          localOnlyDependencies: coordLocalDeps,
        })

        for (const seat of activeSeats) {
          if (seat.role === 'coordinator') continue
          const memberProfile = profileMap.get(seat.profileId)
          const localDeps = Array.from(new Set([
            ...collectLocalOnlyDeps(team.capabilities),
            ...collectLocalOnlyDeps(seat.capabilities),
            ...collectLocalOnlyDeps(memberProfile?.capabilities),
          ]))
          seatItems.push({
            seatId: seat.name.trim(),
            name: seat.name.trim(),
            role: 'seat',
            responsibility: seat.duty,
            modelRoute: seat.modelOverride ?? memberProfile?.defaultModel ?? null,
            hasLocalOnlyCapabilities: localDeps.length > 0,
            localOnlyDependencies: localDeps,
          })
        }

        candidates.push({
          kind: 'standing_team',
          id: team.id,
          name: team.name,
          description: team.description ?? '',
          revision: team.revision,
          rosterTemplate,
          rosterSupported,
          seatCount: seatItems.length,
          seats: seatItems,
        })
      }

      return candidates
    })
  }

  /**
   * Derive an explicit portable release manifest from a real locally authored employee or standing team
   * and run desktop preflight against the live negotiated Linux inventory (or portable baseline when offline).
   *
   * @param rawInput - Local authored entity ID, workspace folder, approved relative paths, and optional overrides.
   * @returns Derived manifest, desktop preflight report, applied remediations, and inventory source.
   */
  preflightRelease(rawInput: CloudPreflightInput): Promise<CloudPreflightResult> {
    return this.mutate(async () => {
      const input = parseReviewedInput(cloudPreflightInputSchema, rawInput)
      if (input.reviewedFiles !== undefined) {
        indexReviewedFileEvidence(input.selectedRelativePaths, input.reviewedFiles)
      }
      const { derived, inventorySource } = await this.deriveFromLocalAuthoringLocked(input)
      if (input.reviewedFiles !== undefined) {
        verifyReviewedFilesAgainstDerivedPayload(input.selectedRelativePaths, input.reviewedFiles, derived)
      }
      return {
        manifest: derived.manifest,
        validation: derived.validation,
        remediatedItems: [...derived.remediatedItems],
        inventorySource,
      }
    })
  }

  /**
   * Derive the portable release manifest on Desktop (or validate a supplied manifest) and submit it
   * over TLS 1.3 to the Linux resident runtime for independent server-side validation.
   *
   * @param rawInput - Local authored entity selection and release options.
   * @returns Both the derived portable manifest and Linux's independent validation report.
   */
  validateReleaseOnServer(rawInput: CloudPreflightInput): Promise<{
    readonly manifest: CloudReleaseManifest
    readonly desktopPreflight: CloudReleaseValidationReport
    readonly linuxValidation: CloudReleaseValidationReport
  }> {
    return this.mutate(async () => {
      const input = parseReviewedInput(cloudPreflightInputSchema, rawInput)
      if (input.reviewedFiles !== undefined) {
        indexReviewedFileEvidence(input.selectedRelativePaths, input.reviewedFiles)
      }
      const { derived } = await this.deriveFromLocalAuthoringLocked(input)
      if (derived.manifest.manifestVersion >= 4 && this.state.lastCapabilities !== undefined && !this.supportsManifestV4()) {
        throw new RemoteError(
          'desktopIm/cloud-invalid-input',
          'Linux resident service does not advertise manifest v4 declarative workflows; upgrade Linux before validating workflow releases',
          {},
        )
      }
      if (input.reviewedFiles !== undefined) {
        verifyReviewedFilesAgainstDerivedPayload(input.selectedRelativePaths, input.reviewedFiles, derived)
      }
      const deviceToken = await this.owner.getOrgDeviceToken?.()
      if (this.client && this.state.orgMember && deviceToken && deviceToken.trim() !== '') {
        const client = this.client
        const linuxValidation = await this.callAdmin(() => client.validateManifestAsMember(deviceToken, derived.manifest))
        return {
          manifest: derived.manifest,
          desktopPreflight: derived.validation,
          linuxValidation,
        }
      }
      const { client, token } = await this.requireEnrolledClient()
      const linuxValidation = await this.callAdmin(() => client.validateManifest(token, derived.manifest))
      return {
        manifest: derived.manifest,
        desktopPreflight: derived.validation,
        linuxValidation,
      }
    })
  }

  /**
   * Derive the portable release manifest and file buffers from the local workspace and upload them
   * to the Linux resident service under a persistent `uploadRequestId` for private staging.
   *
   * @param rawInput - Local authored entity selection, workspace files, and optional persistent uploadRequestId.
   * @returns Staged Linux revision record, validation report, uploadRequestId, and idempotency flag.
   */
  stageRelease(rawInput: CloudStageInput): Promise<CloudStageResult> {
    return this.mutate(async () => {
      const input = parseReviewedInput(cloudStageInputSchema, rawInput)
      if (input.reviewedFiles !== undefined) {
        indexReviewedFileEvidence(input.selectedRelativePaths, input.reviewedFiles)
      }
      const { client, token } = await this.requireEnrolledClient()
      const { derived } = await this.deriveFromLocalAuthoringLocked(input)
      if (derived.manifest.manifestVersion >= 4 && this.state.lastCapabilities !== undefined && !this.supportsManifestV4()) {
        throw new RemoteError(
          'desktopIm/cloud-invalid-input',
          'Linux resident service does not advertise manifest v4 declarative workflows; upgrade Linux before staging workflow releases',
          {},
        )
      }
      const filesToUpload = input.reviewedFiles !== undefined
        ? verifyReviewedFilesAgainstDerivedPayload(input.selectedRelativePaths, input.reviewedFiles, derived)
        : derived.files
      const localDisclosure = await this.enforceLocalDisclosureBeforeTransfer({
        route: 'employee_attachment',
        workspaceDir: input.workspaceDir,
        destinationProjectCode: derived.manifest.projectCode,
        destinationAudienceScope: derived.manifest.desiredAudience.groupReadable ? 'project_members' : 'narrow',
        manifestDigest: derived.validation.manifestDigest,
        files: filesToUpload,
        renewedReviewApprovalId: input.renewedReviewApprovalId,
        explicitReleaseApprovalId: input.explicitReleaseApprovalId,
        explicitReleaseApprovalIds: input.explicitReleaseApprovalIds,
        fileDisclosures: input.fileDisclosures,
      })
      const uploadRequestId = input.uploadRequestId ?? randomUUID()
      const staged = await this.callAdmin(() => client.stageRevision(token, {
        uploadRequestId,
        manifest: derived.manifest,
        files: filesToUpload,
        ...(localDisclosure.fileDisclosures.size > 0 ? { fileDisclosures: localDisclosure.fileDisclosures } : {}),
        ...(localDisclosure.manifestDisclosure !== undefined ? { disclosure: localDisclosure.manifestDisclosure } : {}),
      }))
      return {
        uploadRequestId,
        revision: staged.revision,
        validation: staged.validation,
        idempotentReplay: staged.idempotentReplay,
      }
    })
  }

  /**
   * Promote a staged verified revision on Linux using compare-and-swap against `expectedActiveRevisionId`.
   * When activation enables or preserves cloud ingress, verifies no conflicting local Feishu listener
   * is active and durably records local transfer intent before the cloud can resume the listener.
   *
   * @param rawInput - Revision ID, expected active revision ID, optional persistent activationRequestId, and ingress toggle.
   * @returns Activated revision and updated active deployment state.
   */
  activateRelease(rawInput: CloudActivateInput): Promise<CloudActivateResult> {
    return this.mutate(async () => {
      const input = cloudActivateInputSchema.parse(rawInput)
      const { client, token } = await this.requireEnrolledClient()
      const activationRequestId = input.activationRequestId ?? randomUUID()
      await this.prepareCloudIngressClaimLocked(client, token, {
        targetRevisionId: input.revisionId,
        enableIngress: input.enableIngress,
      })
      return this.callAdmin(() => client.activateRevision(token, {
        activationRequestId,
        revisionId: input.revisionId,
        expectedActiveRevisionId: input.expectedActiveRevisionId,
        ...(input.enableIngress !== undefined ? { enableIngress: input.enableIngress } : {}),
      }))
    })
  }

  /**
   * Roll back future runs on Linux to an earlier verified revision using compare-and-swap.
   * When rollback enables or preserves cloud ingress, verifies no conflicting local Feishu listener
   * is active and durably records local transfer intent before the cloud can resume the listener.
   *
   * @param rawInput - Target prior revision ID, expected current active revision ID, and optional rollbackRequestId.
   * @returns Activated rolled-back revision and updated active deployment state.
   */
  rollbackRelease(rawInput: CloudRollbackInput): Promise<CloudActivateResult> {
    return this.mutate(async () => {
      const input = cloudRollbackInputSchema.parse(rawInput)
      const { client, token } = await this.requireEnrolledClient()
      const rollbackRequestId = input.rollbackRequestId ?? randomUUID()
      await this.prepareCloudIngressClaimLocked(client, token, {
        targetRevisionId: input.targetRevisionId,
        enableIngress: input.enableIngress,
      })
      return this.callAdmin(() => client.rollbackRevision(token, {
        rollbackRequestId,
        targetRevisionId: input.targetRevisionId,
        expectedActiveRevisionId: input.expectedActiveRevisionId,
        ...(input.enableIngress !== undefined ? { enableIngress: input.enableIngress } : {}),
      }))
    })
  }

  /**
   * Inspect active revision, revision history, bound routes, active challenges, live Feishu listener state,
   * and redacted audit log on Linux.
   *
   * @returns Redacted operational snapshot from the Linux resident service.
   */
  inspectServer(): Promise<CloudInspectResult> {
    return this.mutate(async () => {
      const { client, token } = await this.requireEnrolledClient()
      const snapshot = await this.callAdmin(() => client.inspect(token))
      this.state = {
        ...this.state,
        tenantId: snapshot.tenantId,
        lastCapabilities: snapshot.capabilities,
      }
      await this.persist()
      return {
        tenantId: snapshot.tenantId,
        capabilities: snapshot.capabilities,
        active: snapshot.active,
        revisions: [...snapshot.revisions],
        routes: [...snapshot.routes],
        activeChallenges: [...snapshot.activeChallenges],
        feishuListener: snapshot.feishuListener,
        auditLog: [...snapshot.auditLog],
      }
    })
  }

  /**
   * Verify no conflicting local Feishu listener or pairing session is active for `appId`, and
   * durably record a local cloud transfer hold BEFORE the OS-isolated native administrator broker
   * enables cloud ingress or binds a group for that App ID.
   *
   * @param appId - Feishu App ID being claimed by the cloud service.
   * @returns Updated non-secret resident admin status.
   */
  prepareLocalFeishuForCloudClaim(appId: string): Promise<ResidentAdminStatus> {
    return this.mutate(async () => {
      const trimmed = appId.trim()
      if (trimmed === '') {
        throw new RemoteError('desktopIm/cloud-invalid-input', 'Feishu App ID is required', {})
      }
      await this.assertNoConflictingLocalListenerLocked(trimmed)
      await this.recordCloudClaimLocked(trimmed)
      return this.snapshotStatusLocked()
    })
  }

  /**
   * Clear the durable local cloud transfer hold for `appId` ONLY AFTER the OS-isolated native
   * administrator broker received server-confirmed Feishu listener stop (`listenerStopped: true`)
   * from Linux `/v1/admin/feishu/release`.
   *
   * @param appId - Released Feishu App ID.
   * @param releaseProof - Server-confirmed release fields returned by the native broker.
   * @returns Updated non-secret resident admin status.
   */
  recordCloudFeishuReleaseVerified(
    appId: string,
    releaseProof: { readonly released: boolean; readonly listenerStopped: boolean; readonly releasedAt: string },
  ): Promise<ResidentAdminStatus> {
    return this.mutate(async () => {
      const trimmed = appId.trim()
      if (trimmed === '' || !releaseProof.released || !releaseProof.listenerStopped) {
        throw new RemoteError('desktopIm/cloud-invalid-input', 'Server-confirmed Feishu listener stop proof is required', {})
      }
      const nextTransferred = Object.fromEntries(
        Object.entries(this.state.transferredApps).filter(([key]) => key !== trimmed),
      )
      this.state = { ...this.state, transferredApps: nextTransferred }
      await this.persist()
      return this.snapshotStatusLocked()
    })
  }

  /**
   * Check synchronously after `load()` whether `appId` currently has a durable local cloud transfer hold.
   * Unrelated App IDs return `false` so ordinary offline local-first startup proceeds without cloud contact.
   *
   * @param appId - Feishu App ID to check.
   * @returns True when a durable cloud transfer hold is recorded for `appId`.
   */
  hasTransferHold(appId: string): boolean {
    const trimmed = appId.trim()
    return trimmed !== '' && this.state.transferredApps[trimmed] !== undefined
  }

  /**
   * Serialize a local Feishu configuration or pairing state mutation on the ownership queue without
   * contacting the cloud service, preserving offline disabled saves and cancellations while staying
   * atomic with listener authorization and cloud ownership claims.
   *
   * @param work - Local Feishu controller mutation to run exclusively on the ownership queue.
   * @returns Result of `work`.
   */
  runWithLocalFeishuStateLock<T>(work: () => Promise<T>): Promise<T> {
    return this.mutate(work)
  }

  /**
   * Serialize local Feishu listener startup, probing, or pairing against concurrent config writers
   * and cloud claim operations, providing an in-lock authorization callback bound to the exact
   * configured or pairing App ID checked inside the controller transaction.
   *
   * @param work - Local Feishu controller operation receiving the in-lock App ID authorizer.
   * @returns Result of `work` once ownership verification succeeds.
   */
  runWithLocalFeishuListenerGuard<T>(
    work: (authorizeAppId: (appId: string) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    return this.mutate(() => work(appId => this.assertLocalListenerAllowedLocked(appId)))
  }

  private async assertLocalListenerAllowedLocked(appId: string): Promise<void> {
    const trimmed = appId.trim()
    if (trimmed === '') return
    const transfer = this.state.transferredApps[trimmed]
    if (transfer === undefined) return
    // Reversing a cloud transfer requires live server-confirmed shutdown of the cloud Feishu listener.
    if (!this.client || this.state.tokenId === undefined) {
      throw new RemoteError(
        'desktopIm/cloud-ownership-active',
        `Feishu App ID '${trimmed}' was transferred to the cloud resident service; confirm cloud shutdown before enabling a local listener.`,
        {},
      )
    }
    const token = await this.owner.getAdminToken()
    if (!token || token.trim() === '') {
      throw new RemoteError(
        'desktopIm/cloud-ownership-active',
        `Feishu App ID '${trimmed}' was transferred to the cloud resident service; admin verification is required to confirm cloud shutdown.`,
        {},
      )
    }
    let snapshot: Awaited<ReturnType<RemoteResidentAdminClient['inspect']>>
    try {
      snapshot = await this.client.inspect(token)
    } catch {
      throw new RemoteError(
        'desktopIm/cloud-ownership-active',
        `Cannot verify cloud shutdown for transferred Feishu App ID '${trimmed}'; local listener remains blocked to prevent double delivery.`,
        {},
      )
    }
    const activeRevision = snapshot.revisions.find(rev => rev.revisionId === snapshot.active.activeRevisionId)
    const hasEnabledRouteForApp = snapshot.routes.some(
      route => route.appId === trimmed && route.enabled && route.disabledAt === null,
    )
    const hasActiveChallengeForApp = snapshot.activeChallenges.some(
      challenge => challenge.appId === trimmed && (challenge.status === 'pending' || challenge.status === 'captured'),
    )
    const hasPendingTransition = snapshot.active.pendingActivation !== null
    const listener = snapshot.feishuListener
    const ingressVerified = listener.verification === 'verified'
    const listenerStopped = listener.configuredAppId === trimmed
      ? listener.listenerState === 'stopped'
      : listener.listenerState === 'stopped'
        || listener.listenerState === 'not_configured'
        || (listener.configuredAppId !== null && listener.listenerState !== 'unknown')
    const ingressDisabled = listener.ingressEnabled === false && activeRevision?.ingressEnabled === false
    const serverConfirmedRelease = listener.releasedApps[trimmed] !== undefined
    if (
      hasPendingTransition
      || hasEnabledRouteForApp
      || hasActiveChallengeForApp
      || !ingressVerified
      || !listenerStopped
      || !ingressDisabled
      || !serverConfirmedRelease
    ) {
      throw new RemoteError(
        'desktopIm/cloud-ownership-active',
        `Feishu App ID '${trimmed}' is still active or unconfirmed on the cloud resident service; release the cloud listener first before re-enabling locally.`,
        {},
      )
    }
    // Server-confirmed cloud listener shutdown verified; clear local transfer hold so local ownership may resume cleanly.
    const nextTransferred = Object.fromEntries(
      Object.entries(this.state.transferredApps).filter(([key]) => key !== trimmed),
    )
    this.state = { ...this.state, transferredApps: nextTransferred }
    await this.persist()
  }

  /**
   * Request server-confirmed shutdown of cloud task admission and Feishu WebSocket listener ownership
   * for `appId`, clearing the local Desktop transfer hold only after the server proves the listener stopped.
   *
   * @param appId - Feishu App ID to release from cloud back to local Desktop.
   * @param releaseRequestId - Optional persistent idempotency request ID for crash/retry recovery.
   * @returns Confirmed release metadata and updated resident admin status.
   */
  releaseCloudFeishuOwnership(
    appId: string,
    releaseRequestId?: string,
  ): Promise<CloudReleaseOwnershipResult> {
    return this.mutate(async () => {
      const trimmedAppId = appId.trim()
      if (trimmedAppId === '') {
        throw new RemoteError('desktopIm/cloud-invalid-input', 'Feishu App ID is required to release cloud listener ownership', {})
      }
      const { client, token } = await this.requireEnrolledClient()
      const snapshot = await this.callAdmin(() => client.inspect(token))
      const requestId = releaseRequestId?.trim() || randomUUID()
      const released = await this.callAdmin(() => client.releaseFeishuApp(token, {
        releaseRequestId: requestId,
        appId: trimmedAppId,
        expectedActiveRevisionId: snapshot.active.activeRevisionId,
        expectedGeneration: snapshot.active.generation,
      }))
      if (this.state.transferredApps[trimmedAppId] !== undefined) {
        const nextTransferred = Object.fromEntries(
          Object.entries(this.state.transferredApps).filter(([key]) => key !== trimmedAppId),
        )
        this.state = { ...this.state, transferredApps: nextTransferred }
        await this.persist()
      }
      return {
        released: true,
        appId: trimmedAppId,
        listenerStopped: true,
        releasedAt: released.releasedAt,
        status: await this.snapshotStatusLocked(),
        idempotentReplay: released.idempotentReplay,
      }
    })
  }

  /**
   * Reconcile durable cloud transfer intent against local Feishu settings on startup so a transferred
   * App ID never reconnects locally after a restart.
   *
   * @returns Completion once any conflicting local Feishu listener has been disabled.
   */
  reconcileTransferredLocalListener(): Promise<void> {
    return this.mutate(async () => {
      const local = await this.owner.getLocalFeishuSnapshot()
      const localAppId = local.config?.appId
      if (!localAppId) return
      const existing = this.state.transferredApps[localAppId]
      if (existing === undefined) return
      let settled = local
      if (local.enabled || local.phase !== 'off') {
        settled = await this.owner.disableLocalFeishu()
      }
      if (existing.localStoppedConfirmedAt === null && !settled.enabled && settled.phase === 'off') {
        this.state = {
          ...this.state,
          transferredApps: {
            ...this.state.transferredApps,
            [localAppId]: {
              recordedAt: existing.recordedAt,
              localStoppedConfirmedAt: new Date().toISOString(),
            },
          },
        }
        await this.persist()
      }
    })
  }

  /**
   * Explicitly transfer ownership of a locally managed Feishu App ID to the cloud resident service:
   * durably records transfer intent, cancels any active local pairing, disables the local listener,
   * awaits drain and disabled-on-restart persistence, and confirms the local listener stopped.
   *
   * @param appId - Feishu App ID to transfer from local private chat to the cloud resident service.
   * @returns Updated resident admin status confirming local listener stop.
   */
  transferLocalFeishuOwnership(appId: string): Promise<ResidentAdminStatus> {
    return this.mutate(async () => {
      const trimmedAppId = appId.trim()
      if (trimmedAppId === '') {
        throw new RemoteError('desktopIm/cloud-invalid-input', 'Feishu App ID is required for ownership transfer', {})
      }
      const recordedAt = new Date().toISOString()
      this.state = {
        ...this.state,
        transferredApps: {
          ...this.state.transferredApps,
          [trimmedAppId]: { recordedAt, localStoppedConfirmedAt: null },
        },
      }
      await this.persist()

      let local = await this.owner.getLocalFeishuSnapshot()
      if (local.pairing !== undefined && (local.pairing.status === 'listening' || local.pairing.status === 'matched')) {
        if (local.pairing.appId === trimmedAppId) {
          local = await this.owner.cancelLocalFeishuPairing()
        }
      }
      if (local.config?.appId === trimmedAppId && (local.enabled || local.phase !== 'off')) {
        local = await this.owner.disableLocalFeishu()
      }
      if (
        (local.config?.appId === trimmedAppId && (local.enabled || local.phase !== 'off'))
        || (local.pairing?.appId === trimmedAppId && local.pairing.status === 'listening')
      ) {
        throw new RemoteError(
          'desktopIm/cloud-ownership-active',
          `Local Feishu listener for App ID '${trimmedAppId}' did not stop cleanly; cloud binding remains blocked`,
          {},
        )
      }

      this.state = {
        ...this.state,
        transferredApps: {
          ...this.state.transferredApps,
          [trimmedAppId]: { recordedAt, localStoppedConfirmedAt: new Date().toISOString() },
        },
      }
      await this.persist()
      return this.snapshotStatusLocked()
    })
  }

  /**
   * Start a single-use guided Feishu group binding challenge on Linux after verifying no active local
   * Feishu listener owns the same App ID and durably recording local transfer intent before cloud
   * resume or challenge listening starts.
   *
   * @param rawInput - App ID, project code, target revision ID, authorized platform sender, and optional TTL.
   * @returns Challenge metadata and single-use copyable code.
   */
  beginGroupBinding(rawInput: CloudGroupBindingBeginInput): Promise<CloudGroupBindingBeginResult> {
    return this.mutate(async () => {
      const input = cloudGroupBindingBeginInputSchema.parse(rawInput)
      await this.assertNoConflictingLocalListenerLocked(input.appId)
      const { client, token } = await this.requireEnrolledClient()
      await this.recordCloudClaimLocked(input.appId)
      return this.callAdmin(() => client.beginGroupBinding(token, {
        appId: input.appId,
        projectCode: input.projectCode,
        targetRevisionId: input.targetRevisionId,
        authorizedSender: {
          provider: input.authorizedSender.provider,
          appId: input.authorizedSender.appId,
          tenantId: input.authorizedSender.tenantId,
          family: input.authorizedSender.family,
          value: input.authorizedSender.value,
        },
        ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      }))
    })
  }

  /**
   * Poll redacted status of an active guided Feishu group binding challenge on Linux.
   *
   * @param challengeId - Challenge UUID.
   * @returns Redacted challenge status including `capturedChatId` once matched.
   */
  getGroupBindingStatus(challengeId: string): Promise<CloudGroupBindingBeginResult['challenge']> {
    return this.mutate(async () => {
      const parsedId = z.uuid().parse(challengeId)
      const { client, token } = await this.requireEnrolledClient()
      return this.callAdmin(() => client.getGroupBindingStatus(token, parsedId))
    })
  }

  /**
   * Confirm a captured Feishu group binding challenge on Linux after re-checking that no local listener
   * is active for the same App ID and ensuring durable local transfer intent is recorded before commit.
   *
   * @param rawInput - Challenge ID, App ID, bot Open ID, recipient policy, group readability, and named approvers.
   * @returns Committed cloud group route and confirmed challenge.
   */
  confirmGroupBinding(rawInput: CloudGroupBindingConfirmInput): Promise<CloudGroupBindingConfirmResult> {
    return this.mutate(async () => {
      const input = cloudGroupBindingConfirmInputSchema.parse(rawInput)
      await this.assertNoConflictingLocalListenerLocked(input.appId)
      const { client, token } = await this.requireEnrolledClient()
      await this.recordCloudClaimLocked(input.appId)
      return this.callAdmin(() => client.confirmGroupBinding(token, {
        challengeId: input.challengeId,
        botOpenId: input.botOpenId,
        recipientPolicy: input.recipientPolicy,
        groupReadable: input.groupReadable,
        approvers: input.approvers,
      }))
    })
  }

  /**
   * Cancel a pending or captured Feishu group binding challenge without activating a route.
   *
   * @param challengeId - Challenge UUID.
   * @returns Updated cancelled challenge status.
   */
  cancelGroupBinding(challengeId: string): Promise<CloudGroupBindingBeginResult['challenge']> {
    return this.mutate(async () => {
      const parsedId = z.uuid().parse(challengeId)
      const { client, token } = await this.requireEnrolledClient()
      return this.callAdmin(() => client.cancelGroupBinding(token, parsedId))
    })
  }

  /**
   * Stop new mutations and await in-flight operations before shutdown.
   *
   * @returns Completion once serialized work settles.
   */
  async close(): Promise<void> {
    this.disposed = true
    await this.tail.catch((_error: unknown) => {
      // Shutdown only awaits quiescence; callers already observed individual failures.
    })
  }

  private async deriveFromLocalAuthoringLocked(input: z.output<typeof cloudPreflightInputSchema>): Promise<{
    readonly derived: DerivedCloudRelease
    readonly inventorySource: 'live-linux' | 'portable-baseline'
  }> {
    const registry = this.owner.getAssistants()
    if (!registry) {
      throw new RemoteError('desktopIm/cloud-assistants-unavailable', 'Assistant registry service is unavailable on this Desktop Host', {})
    }
    let workspaceCanonical = ''
    if (input.selectedRelativePaths.length > 0) {
      if (!isAbsolute(input.workspaceDir)) {
        throw new RemoteError('desktopIm/cloud-invalid-input', 'Select an absolute local workspace folder', {})
      }
      workspaceCanonical = await realpath(input.workspaceDir)
      const info = await stat(workspaceCanonical)
      if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) {
        throw new RemoteError('desktopIm/cloud-invalid-input', 'Select a local workspace folder owned by this desktop user', {})
      }
    }

    const liveInventory = this.state.lastCapabilities
    const effectiveTenantId = input.tenantId ?? liveInventory?.tenantId ?? this.state.tenantId ?? 'local-preflight'
    const requestsOptionalWebGrants = input.webGrants !== undefined
      && seatRequestsOptionalWebGrants({ webGrants: input.webGrants })
    const requestsConnectorGrants = input.connectorGrants !== undefined
      && seatRequestsConnectorGrants({ connectorGrants: input.connectorGrants })
    if (input.sourceKind !== 'employee' && requestsOptionalWebGrants) {
      throw new RemoteError(
        'desktopIm/cloud-invalid-input',
        'Optional public web capabilities are only supported on reviewed single-employee publications',
        {},
      )
    }
    if (input.sourceKind !== 'employee' && requestsConnectorGrants) {
      throw new RemoteError(
        'desktopIm/cloud-invalid-input',
        'Institution connector capabilities are only supported on reviewed single-employee publications',
        {},
      )
    }
    if (input.sourceKind === 'workflow' && input.workflowTarget === undefined) {
      throw new RemoteError(
        'desktopIm/cloud-invalid-input',
        'Declarative workflow releases require an exact workflowTarget (workflowId and workflowVersion)',
        {},
      )
    }
    if (input.sourceKind !== 'workflow' && input.workflowTarget !== undefined) {
      throw new RemoteError(
        'desktopIm/cloud-invalid-input',
        'workflowTarget is only allowed when sourceKind is "workflow"',
        {},
      )
    }

    // Read and verify reviewedFiles against on-disk regular-file bytes & SHA-256 digests BEFORE
    // issuing any outbound HTTPS capability-status or readiness request, and freeze the verified
    // buffers so subsequent async network round-trips cannot expose a post-review disk mutation.
    const preVerifiedFiles = input.reviewedFiles !== undefined
      ? await readAndVerifyReviewedFilesOnDisk(
        workspaceCanonical,
        input.selectedRelativePaths,
        input.reviewedFiles,
      )
      : undefined

    let liveWebReadiness: CloudWebReadinessSnapshot | undefined
    let liveDisabledCapabilities: readonly CapabilityDisableState[] = []
    if (requestsOptionalWebGrants && this.state.endpointUrl !== undefined) {
      const capabilityStatus = await this.fetchLiveCapabilityStatusLocked().catch(() => null)
      if (capabilityStatus !== null) {
        liveWebReadiness = capabilityStatus.webReadiness
        liveDisabledCapabilities = capabilityStatus.disabledCapabilities
      } else {
        const publicReadiness = await this.requireClient().probeWebReadiness().catch(() => null)
        if (publicReadiness !== null) liveWebReadiness = publicReadiness.webReadiness
      }
    }
    let liveConnectorReadiness: CloudPhaseDReadinessSnapshot | undefined
    if (requestsConnectorGrants && this.state.endpointUrl !== undefined && this.supportsManifestV5()) {
      const readiness = await this.fetchLivePhaseDReadinessLocked().catch(() => null)
      if (readiness !== null) liveConnectorReadiness = readiness
    }
    let liveSupportedWorkflows: readonly CloudWorkflowDescriptor[] | undefined
    if (input.sourceKind === 'workflow') {
      if (liveInventory !== undefined && !liveInventory.manifestVersions.includes(4)) {
        liveSupportedWorkflows = []
      } else if (this.state.endpointUrl !== undefined && this.supportsManifestV4()) {
        const readiness = await this.fetchLivePhaseCReadinessLocked().catch(() => null)
        liveSupportedWorkflows = readiness !== null && readiness.workflows.qualified
          ? readiness.workflows.supportedWorkflows
          : []
      }
    }
    const inventory: LinuxCapabilityInventory = liveInventory ?? createLinuxCapabilityInventory({
      tenantId: effectiveTenantId,
      authorizedProjects: [input.projectCode],
      availableModelRoutes: [
        ...this.owner.listLocalProviders().map(provider => ({
          provider,
          model: input.defaultModelRoute.provider === provider ? input.defaultModelRoute.model : 'default',
        })),
      ],
      provisionedModelCredentialRefs: [],
    })
    const inventorySource = liveInventory !== undefined ? 'live-linux' : 'portable-baseline'

    const normalizedAudience = input.desiredAudience === undefined
      ? undefined
      : {
        ...(input.desiredAudience.dmMode !== undefined ? { dmMode: input.desiredAudience.dmMode } : {}),
        ...(input.desiredAudience.groupReadable !== undefined ? { groupReadable: input.desiredAudience.groupReadable } : {}),
        ...(input.desiredAudience.groupDeliveryPolicy !== undefined
          ? { groupDeliveryPolicy: input.desiredAudience.groupDeliveryPolicy }
          : {}),
        ...(input.desiredAudience.desiredGroupLabel !== undefined
          ? { desiredGroupLabel: input.desiredAudience.desiredGroupLabel }
          : {}),
        ...(input.desiredAudience.approvers !== undefined ? { approvers: input.desiredAudience.approvers } : {}),
        ...(input.desiredAudience.readers !== undefined ? { readers: input.desiredAudience.readers } : {}),
      }

    if (input.sourceKind === 'employee') {
      const profile = await registry.getProfile(input.sourceId)
      if (!profile || profile.deletedAt !== undefined || profile.archivedAt !== undefined) {
        throw new RemoteError('desktopIm/cloud-candidate-not-found', `Authored employee '${input.sourceId}' is missing or archived`, {})
      }
      const derived = await deriveCloudReleaseFromLocalAuthoring({
        source: { kind: 'employee', profile },
        tenantId: effectiveTenantId,
        projectCode: input.projectCode,
        ...(input.projectTitle !== undefined ? { projectTitle: input.projectTitle } : {}),
        workspaceDir: workspaceCanonical,
        ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
        selectedRelativePaths: input.selectedRelativePaths,
        ...(input.groupReadablePaths !== undefined ? { groupReadablePaths: input.groupReadablePaths } : {}),
        guidelinesFile: input.guidelinesFile,
        defaultModelRoute: input.defaultModelRoute,
        defaultModelCredentialRef: input.defaultModelCredentialRef,
        ...(input.extraRequiredSkills !== undefined ? { extraRequiredSkills: input.extraRequiredSkills } : {}),
        ...(input.stripLocalOnlyCapabilities !== undefined ? { stripLocalOnlyCapabilities: input.stripLocalOnlyCapabilities } : {}),
        ...(input.webGrants !== undefined ? { webGrants: input.webGrants } : {}),
        ...(input.connectorGrants !== undefined ? { connectorGrants: input.connectorGrants } : {}),
        ...(input.enableProjectMaterialTools !== undefined ? { enableProjectMaterialTools: input.enableProjectMaterialTools } : {}),
        ...(liveWebReadiness !== undefined ? { webReadiness: liveWebReadiness } : {}),
        ...(liveConnectorReadiness !== undefined ? { connectorReadiness: liveConnectorReadiness } : {}),
        ...(liveDisabledCapabilities.length > 0 ? { disabledCapabilities: liveDisabledCapabilities } : {}),
        ...(preVerifiedFiles !== undefined ? { preVerifiedFiles } : {}),
        ...(input.seatOverrides !== undefined ? { seatOverrides: input.seatOverrides } : {}),
        ...(normalizedAudience !== undefined ? { desiredAudience: normalizedAudience } : {}),
        inventory,
        enforceProvisionedCredentialRefs: liveInventory !== undefined,
      })
      return { derived, inventorySource }
    }

    if (input.sourceKind === 'workflow') {
      const workflowTarget = input.workflowTarget
      if (workflowTarget === undefined) {
        throw new RemoteError(
          'desktopIm/cloud-invalid-input',
          'Declarative workflow releases require an exact workflowTarget (workflowId and workflowVersion)',
          {},
        )
      }
      const profile = await registry.getProfile(input.sourceId)
      if (!profile || profile.deletedAt !== undefined || profile.archivedAt !== undefined) {
        throw new RemoteError('desktopIm/cloud-candidate-not-found', `Authored employee '${input.sourceId}' is missing or archived`, {})
      }
      const derived = await deriveCloudReleaseFromLocalAuthoring({
        source: {
          kind: 'workflow',
          workflowId: workflowTarget.workflowId,
          workflowVersion: workflowTarget.workflowVersion,
          profile,
        },
        tenantId: effectiveTenantId,
        projectCode: input.projectCode,
        ...(input.projectTitle !== undefined ? { projectTitle: input.projectTitle } : {}),
        workspaceDir: workspaceCanonical,
        ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
        selectedRelativePaths: input.selectedRelativePaths,
        ...(input.groupReadablePaths !== undefined ? { groupReadablePaths: input.groupReadablePaths } : {}),
        guidelinesFile: input.guidelinesFile,
        defaultModelRoute: input.defaultModelRoute,
        defaultModelCredentialRef: input.defaultModelCredentialRef,
        ...(input.extraRequiredSkills !== undefined ? { extraRequiredSkills: input.extraRequiredSkills } : {}),
        ...(input.stripLocalOnlyCapabilities !== undefined ? { stripLocalOnlyCapabilities: input.stripLocalOnlyCapabilities } : {}),
        ...(input.enableProjectMaterialTools !== undefined ? { enableProjectMaterialTools: input.enableProjectMaterialTools } : {}),
        ...(liveSupportedWorkflows !== undefined ? { supportedWorkflows: liveSupportedWorkflows } : {}),
        ...(preVerifiedFiles !== undefined ? { preVerifiedFiles } : {}),
        ...(input.seatOverrides !== undefined ? { seatOverrides: input.seatOverrides } : {}),
        ...(normalizedAudience !== undefined ? { desiredAudience: normalizedAudience } : {}),
        inventory,
        enforceProvisionedCredentialRefs: liveInventory !== undefined,
      })
      return { derived, inventorySource }
    }

    const team = await registry.getTeam(input.sourceId)
    if (!team || team.deletedAt !== undefined || team.archivedAt !== undefined) {
      throw new RemoteError('desktopIm/cloud-candidate-not-found', `Authored standing team '${input.sourceId}' is missing or archived`, {})
    }
    const [seats, profiles] = await Promise.all([
      registry.listSeats(team.id),
      registry.listProfiles(true),
    ])
    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'standing_team', team, seats, profiles },
      tenantId: effectiveTenantId,
      projectCode: input.projectCode,
      ...(input.projectTitle !== undefined ? { projectTitle: input.projectTitle } : {}),
      workspaceDir: workspaceCanonical,
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      selectedRelativePaths: input.selectedRelativePaths,
      ...(input.groupReadablePaths !== undefined ? { groupReadablePaths: input.groupReadablePaths } : {}),
      guidelinesFile: input.guidelinesFile,
      defaultModelRoute: input.defaultModelRoute,
      defaultModelCredentialRef: input.defaultModelCredentialRef,
      ...(input.extraRequiredSkills !== undefined ? { extraRequiredSkills: input.extraRequiredSkills } : {}),
      ...(input.stripLocalOnlyCapabilities !== undefined ? { stripLocalOnlyCapabilities: input.stripLocalOnlyCapabilities } : {}),
      ...(preVerifiedFiles !== undefined ? { preVerifiedFiles } : {}),
      ...(input.seatOverrides !== undefined ? { seatOverrides: input.seatOverrides } : {}),
      ...(normalizedAudience !== undefined ? { desiredAudience: normalizedAudience } : {}),
      inventory,
      enforceProvisionedCredentialRefs: liveInventory !== undefined,
    })
    return { derived, inventorySource }
  }

  private async prepareCloudIngressClaimLocked(
    client: RemoteResidentAdminClient,
    token: string,
    params: {
      readonly targetRevisionId: string
      readonly enableIngress?: boolean | undefined
    },
  ): Promise<void> {
    if (params.enableIngress === false) return
    const snapshot = await this.callAdmin(() => client.inspect(token))
    const activeRev = snapshot.revisions.find(rev => rev.revisionId === snapshot.active.activeRevisionId)
    const targetRev = snapshot.revisions.find(rev => rev.revisionId === params.targetRevisionId)
    const targetProjectCode = targetRev?.projectCode ?? activeRev?.projectCode
    const activeRoutesForProject = snapshot.routes.filter(
      route => route.enabled
        && route.disabledAt === null
        && (targetProjectCode === undefined || route.projectCode === targetProjectCode),
    )
    const willEnableIngress = params.enableIngress === true
      || activeRev?.ingressEnabled === true
      || snapshot.feishuListener.ingressEnabled === true
      || activeRoutesForProject.length > 0
      || snapshot.active.pendingActivation?.enableIngress === true
    if (!willEnableIngress) return

    if (snapshot.feishuListener.verification !== 'verified') {
      throw new RemoteError(
        'desktopIm/cloud-ownership-active',
        'Cannot verify cloud Feishu listener ownership before enabling cloud ingress (ingress unreachable); verify cloud status before activating.',
        {},
      )
    }

    const claimedAppIds = new Set<string>()
    if (snapshot.feishuListener.configuredAppId !== null) {
      claimedAppIds.add(snapshot.feishuListener.configuredAppId)
    }
    for (const route of activeRoutesForProject) {
      claimedAppIds.add(route.appId)
    }
    if (snapshot.active.pendingActivation?.resumeFeishuAppId) {
      claimedAppIds.add(snapshot.active.pendingActivation.resumeFeishuAppId)
    }
    if (snapshot.active.pendingActivation?.groupRoute?.appId) {
      claimedAppIds.add(snapshot.active.pendingActivation.groupRoute.appId)
    }

    for (const appId of claimedAppIds) {
      await this.assertNoConflictingLocalListenerLocked(appId)
    }
    for (const appId of claimedAppIds) {
      await this.recordCloudClaimLocked(appId)
    }
  }

  private async recordCloudClaimLocked(appId: string): Promise<void> {
    const trimmed = appId.trim()
    if (trimmed === '') return
    const existing = this.state.transferredApps[trimmed]
    if (existing !== undefined && existing.localStoppedConfirmedAt !== null) return
    const nowIso = new Date().toISOString()
    this.state = {
      ...this.state,
      transferredApps: {
        ...this.state.transferredApps,
        [trimmed]: {
          recordedAt: existing?.recordedAt ?? nowIso,
          localStoppedConfirmedAt: existing?.localStoppedConfirmedAt ?? nowIso,
        },
      },
    }
    await this.persist()
  }

  private async assertNoConflictingLocalListenerLocked(appId: string): Promise<void> {
    const local = await this.owner.getLocalFeishuSnapshot()
    const activeSameApp = local.config?.appId === appId && (local.enabled || local.phase !== 'off')
    const pairingSameApp = local.pairing?.appId === appId
      && (local.pairing.status === 'listening' || local.pairing.status === 'matched')
    if (activeSameApp || pairingSameApp) {
      throw new RemoteError(
        'desktopIm/cloud-ownership-active',
        `Feishu App ID '${appId}' is currently owned by the local desktop listener. Transfer ownership (stopping the local listener) or choose a separate Feishu App ID first.`,
        {},
      )
    }
  }

  /**
   * Read the non-secret v2 organization connection, enrolled device identity, pending enrollment, and publish draft.
   * Never returns private keys, device bearer tokens, or administrator session tokens.
   *
   * @returns Redacted organization connection summary.
   */
  getOrgConnectionStatus(): Promise<CloudOrgConnectionSummary> {
    return this.mutate(() => this.snapshotOrgConnectionLocked())
  }

  /**
   * Verify the member-facing endpoint against the configured tenant before issuing an invitation.
   * The transient request carries no enrollment, device or administrator credentials.
   * @param rawInput - Administrator-supplied HTTPS URL and trusted certificate details.
   * @returns Whether the pinned service identifies the enrolled organization.
   */
  probeMemberEndpoint(rawInput: MemberEndpoint): Promise<boolean> {
    return this.mutate(async () => {
      const input = memberEndpointSchema.parse(rawInput)
      const { client } = await this.requireEnrolledDeviceLocked()
      const candidate = this.buildTransientOrConfiguredClient(input)
      const [known, probe] = await Promise.all([
        this.callAdmin(() => client.probeCapabilities()),
        this.callAdmin(() => candidate.probeCapabilities()),
      ])
      if (probe.capabilities.tenantId !== this.state.tenantId || probe.organizationName !== known.organizationName) return false
      if (known.serviceInstanceId) return known.serviceInstanceId === probe.serviceInstanceId
      return input.serverCertSha256 === this.state.serverCertSha256
    })
  }

  /**
   * Inspect a trusted organization invitation over pinned TLS 1.3 BEFORE joining so Desktop displays
   * the verified organization name, intended member identity, and authorized projects.
   *
   * @param rawInput - Invitation code and optional endpoint/pin override.
   * @returns Verified invitation metadata from Linux.
   */
  inspectCloudInvite(rawInput: CloudInviteInspectInput): Promise<CloudInviteInspectResult> {
    return this.mutate(async () => {
      const input = cloudInviteInspectInputSchema.parse(rawInput)
      const client = this.buildTransientOrConfiguredClient(input)
      const inspected = await this.callAdmin(() => client.inspectInvitation(input.inviteCode))
      return {
        inviteId: inspected.inviteId,
        tenantId: inspected.tenantId,
        organizationName: inspected.organizationName,
        intendedMemberId: inspected.intendedMemberId,
        intendedDisplayName: inspected.intendedDisplayName,
        authorizedProjects: [...inspected.authorizedProjects],
        status: inspected.status,
        expiresAt: inspected.expiresAt,
      }
    })
  }

  /**
   * Claim a trusted organization invitation using a freshly generated Ed25519 device key pair,
   * storing only the pending member device private key in Desktop credentials and displaying
   * the server-issued verification code for administrator confirmation.
   *
   * @param rawInput - Invitation code, optional endpoint/pin override, and device label.
   * @returns Pending enrollment verification code and updated non-secret connection status.
   */
  claimCloudInvite(rawInput: CloudInviteClaimInput): Promise<CloudInviteClaimResult> {
    return this.mutate(async () => {
      const input = cloudInviteClaimInputSchema.parse(rawInput)
      if (input.endpointUrl !== undefined) {
        await this.applyEndpointChangeLocked({
          endpointUrl: input.endpointUrl,
          ...(input.caCertPem !== undefined ? { caCertPem: input.caCertPem } : {}),
          ...(input.serverCertSha256 !== undefined ? { serverCertSha256: input.serverCertSha256 } : {}),
        })
      }
      const client = this.requireClient()
      const keyPair = generateDeviceKeyPair()
      const deviceLabel = input.deviceLabel ?? 'Octopus Desktop'
      const claimed = await this.callAdmin(() => client.claimInvitation({
        inviteCode: input.inviteCode,
        deviceLabel,
        publicKeyPem: keyPair.publicKeyPem,
      }))
      await this.setPendingEnrollmentKeyLocked(keyPair.privateKeyPem)
      this.state = {
        ...this.state,
        schemaVersion: 2,
        tenantId: claimed.tenantId,
        organizationName: claimed.organizationName,
        pendingEnrollment: {
          kind: 'member',
          enrollmentId: claimed.enrollmentId,
          tenantId: claimed.tenantId,
          organizationName: claimed.organizationName,
          intendedMemberId: claimed.memberId,
          intendedDisplayName: claimed.displayName,
          deviceId: claimed.deviceId,
          deviceLabel,
          publicKeyFingerprint: claimed.publicKeyFingerprint,
          verificationCode: claimed.verificationCode,
          proofChallenge: claimed.proofChallenge,
          expiresAt: claimed.expiresAt,
        },
      }
      await this.persist()
      const status = await this.snapshotOrgConnectionLocked()
      return {
        enrollment: {
          enrollmentId: claimed.enrollmentId,
          tenantId: claimed.tenantId,
          organizationName: claimed.organizationName,
          intendedMemberId: claimed.memberId,
          intendedDisplayName: claimed.displayName,
          deviceId: claimed.deviceId,
          verificationCode: claimed.verificationCode,
          expiresAt: claimed.expiresAt,
        },
        status,
      }
    })
  }

  /**
   * Complete a confirmed member invitation enrollment by proving possession of the pending Ed25519
   * device key and storing only the resulting member device credential in Desktop credentials.
   *
   * @param enrollmentId - Optional pending enrollment UUID (defaults to the stored pending enrollment).
   * @returns Updated non-secret organization connection summary.
   */
  completeCloudInvite(enrollmentId?: string): Promise<CloudOrgConnectionSummary> {
    return this.mutate(async () => {
      const client = this.requireClient()
      const pending = this.state.pendingEnrollment
      if (!pending || pending.kind !== 'member') {
        throw new RemoteError('desktopIm/cloud-not-enrolled', 'No pending organization invitation claim to complete', {})
      }
      const targetEnrollmentId = enrollmentId ?? pending.enrollmentId
      if (targetEnrollmentId !== pending.enrollmentId) {
        throw new RemoteError('desktopIm/cloud-invalid-input', 'Enrollment ID does not match the active pending claim', {})
      }
      const privateKeyPem = await this.getPendingEnrollmentKeyLocked()
      if (!privateKeyPem) {
        throw new RemoteError('desktopIm/cloud-not-enrolled', 'Pending device signing key is missing; claim the invitation again', {})
      }
      const signatureBase64 = signDeviceProof(privateKeyPem, pending.proofChallenge)
      const completed = await this.callAdmin(() => client.completeMemberEnrollment({
        enrollmentId: pending.enrollmentId,
        signatureBase64,
      }))
      await this.setOrgDeviceSecretsLocked(completed.deviceToken, privateKeyPem)
      await this.clearPendingEnrollmentKeyLocked()
      const { pendingEnrollment: _cleared, ...restState } = this.state
      this.state = {
        ...restState,
        schemaVersion: 2,
        tenantId: completed.tenantId,
        organizationName: completed.organizationName,
        lastCapabilities: completed.capabilities,
        orgMember: {
          memberId: completed.member.memberId,
          displayName: completed.member.displayName,
          role: completed.member.role,
          authorizedProjects: [...completed.member.authorizedProjects],
          deviceId: completed.device.deviceId,
          deviceLabel: completed.device.label,
          publicKeyFingerprint: completed.device.publicKeyFingerprint,
        },
      }
      await this.persist()
      return this.snapshotOrgConnectionLocked()
    })
  }

  /**
   * Start first-device administrator enrollment on the companion side: generates an Ed25519 device key pair,
   * requests the Linux SSH challenge, signs the device proof, and returns the challenge payload for the
   * OS-isolated native Rust administrator broker (companion never sees the resulting `AdminSession`).
   *
   * @param rawInput - Member ID, optional endpoint/pin override, and device label.
   * @returns Challenge details and Ed25519 signature ready for the native Rust broker.
   */
  beginFirstAdminEnrollment(rawInput: CloudFirstAdminBeginInput): Promise<CloudFirstAdminBeginResult> {
    return this.mutate(async () => {
      const input = cloudFirstAdminBeginInputSchema.parse(rawInput)
      if (input.endpointUrl !== undefined) {
        await this.applyEndpointChangeLocked({
          endpointUrl: input.endpointUrl,
          ...(input.caCertPem !== undefined ? { caCertPem: input.caCertPem } : {}),
          ...(input.serverCertSha256 !== undefined ? { serverCertSha256: input.serverCertSha256 } : {}),
        })
      }
      const client = this.requireClient()
      const keyPair = generateDeviceKeyPair()
      const deviceLabel = input.deviceLabel ?? 'Octopus Desktop'
      const begun = await this.callAdmin(() => client.beginFirstAdminEnrollment({
        memberId: input.memberId,
        deviceLabel,
        publicKeyPem: keyPair.publicKeyPem,
      }))
      const signatureBase64 = signDeviceProof(keyPair.privateKeyPem, begun.proofChallenge)
      await this.setPendingEnrollmentKeyLocked(keyPair.privateKeyPem)
      this.state = {
        ...this.state,
        schemaVersion: 2,
        tenantId: begun.tenantId,
        organizationName: begun.organizationName,
        negotiatedProtocolVersion: begun.protocolVersion,
        lastCapabilities: begun.capabilities,
        pendingEnrollment: {
          kind: 'first_admin',
          enrollmentId: begun.enrollmentId,
          tenantId: begun.tenantId,
          organizationName: begun.organizationName,
          intendedMemberId: begun.memberId,
          intendedDisplayName: begun.displayName,
          deviceId: begun.deviceId,
          deviceLabel,
          publicKeyFingerprint: begun.publicKeyFingerprint,
          verificationCode: 'SSH-VERIFIED',
          proofChallenge: begun.proofChallenge,
          expiresAt: begun.expiresAt,
        },
      }
      await this.persist()
      const endpointUrl = this.state.endpointUrl
      if (!endpointUrl) {
        throw new RemoteError('desktopIm/cloud-not-configured', 'Configure the Linux resident service endpoint first', {})
      }
      return {
        enrollmentId: begun.enrollmentId,
        challengeId: begun.challengeId,
        nonce: begun.nonce,
        tenantId: begun.tenantId,
        organizationName: begun.organizationName,
        memberId: begun.memberId,
        displayName: begun.displayName,
        deviceId: begun.deviceId,
        publicKeyFingerprint: begun.publicKeyFingerprint,
        signatureBase64,
        expiresAt: begun.expiresAt,
        endpointUrl,
        caCertPem: this.state.caCertPem ?? null,
        serverCertSha256: this.state.serverCertSha256 ?? null,
      }
    })
  }

  /**
   * Persist ONLY the ordinary member device credential and non-secret organization metadata after
   * the native Rust administrator broker completed `/v1/org/enroll/first-admin/complete` and retained
   * `adminSession.sessionToken` strictly in Rust process RAM.
   *
   * @param rawInput - Redacted enrollment response from the native Rust broker.
   * @returns Updated non-secret organization connection summary.
   */
  saveEnrolledFirstAdminDevice(rawInput: CloudSaveFirstAdminDeviceInput): Promise<CloudOrgConnectionSummary> {
    return this.mutate(async () => {
      const input = cloudSaveFirstAdminDeviceInputSchema.parse(rawInput)
      if ('source' in input) {
        const endpoint = { endpointUrl: input.endpointUrl, serverCertSha256: input.serverCertSha256, caCertPem: input.caCertPem }
        const client = this.buildTransientOrConfiguredClient(endpoint)
        const status = await this.callAdmin(() => client.getOrgStatus(input.deviceToken))
        if (!status.isHostAdmin || status.role !== 'admin' || status.tenantId !== input.tenantId
          || status.deviceId !== input.deviceId || status.memberId !== input.memberId) {
          throw new RemoteError('desktopIm/cloud-invalid-input', 'Server did not confirm the enrolled administrator device', {})
        }
        if (!this.owner.setOrgDeviceToken) {
          throw new RemoteError('desktopIm/bootstrap-failed', 'Device credential storage is unavailable', {})
        }
        await this.applyEndpointChangeLocked(endpoint)
        await this.owner.clearOrgDevicePrivateKey?.()
        await this.clearPendingEnrollmentKeyLocked()
        await this.owner.setOrgDeviceToken(input.deviceToken)
        const { pendingEnrollment: _cleared, ...state } = this.state
        this.state = {
          ...state,
          tenantId: status.tenantId,
          organizationName: status.organizationName,
          negotiatedProtocolVersion: 1,
          lastCapabilities: status.capabilities,
          orgMember: {
            nativeAdminDevice: true,
            memberId: status.memberId,
            displayName: status.displayName,
            role: status.role,
            authorizedProjects: [...status.authorizedProjects],
            deviceId: status.deviceId,
            deviceLabel: status.deviceLabel,
            publicKeyFingerprint: input.publicKeyFingerprint,
          },
        }
        await this.persist()
        return this.snapshotOrgConnectionLocked()
      }
      const pending = this.state.pendingEnrollment
      const privateKeyPem = await this.getPendingEnrollmentKeyLocked()
      if (!pending || pending.enrollmentId !== input.enrollmentId || !privateKeyPem) {
        throw new RemoteError('desktopIm/cloud-invalid-input', 'Matching pending first-administrator device key not found', {})
      }
      await this.setOrgDeviceSecretsLocked(input.deviceToken, privateKeyPem)
      await this.clearPendingEnrollmentKeyLocked()
      const { pendingEnrollment: _cleared, ...restState } = this.state
      this.state = {
        ...restState,
        schemaVersion: 2,
        tenantId: input.tenantId,
        organizationName: input.organizationName,
        lastCapabilities: input.capabilities,
        orgMember: {
          memberId: input.member.memberId,
          displayName: input.member.displayName,
          role: input.member.role,
          authorizedProjects: [...input.member.authorizedProjects],
          deviceId: input.device.deviceId,
          deviceLabel: input.device.label,
          publicKeyFingerprint: input.device.publicKeyFingerprint,
        },
      }
      await this.persist()
      return this.snapshotOrgConnectionLocked()
    })
  }

  /**
   * Start a fresh SSH administrator session challenge using the enrolled member device credential
   * and sign the device proof so the native Rust broker can complete SSH verification and exchange
   * into Rust RAM without exposing any `AdminSession` token to the companion.
   *
   * @returns Challenge and device proof handed to the native Rust broker.
   */
  beginAdminSessionChallenge(): Promise<CloudAdminChallengeBeginResult> {
    return this.mutate(async () => {
      const { client, deviceToken, privateKeyPem, member } = await this.requireEnrolledDeviceLocked()
      if (!privateKeyPem) {
        throw new RemoteError('desktopIm/cloud-not-enrolled', 'Use the native administrator connection to unlock this device', {})
      }
      const challenge = await this.callAdmin(() => client.beginAdminSessionChallenge(deviceToken))
      const signatureBase64 = signDeviceProof(privateKeyPem, challenge.proofChallenge)
      const endpointUrl = this.state.endpointUrl
      if (!endpointUrl) {
        throw new RemoteError('desktopIm/cloud-not-configured', 'Configure the Linux resident service endpoint first', {})
      }
      return {
        challengeId: challenge.challengeId,
        nonce: challenge.nonce,
        tenantId: challenge.tenantId,
        memberId: challenge.memberId,
        deviceId: challenge.deviceId,
        publicKeyFingerprint: member.publicKeyFingerprint,
        signatureBase64,
        deviceToken,
        endpointUrl,
        caCertPem: this.state.caCertPem ?? null,
        serverCertSha256: this.state.serverCertSha256 ?? null,
        expiresAt: challenge.expiresAt,
      }
    })
  }

  /**
   * Revoke the current desktop device on Linux using its own member device token and wipe local device secrets.
   *
   * @param reason - Optional revocation reason recorded in the Linux audit log.
   * @returns Updated disconnected organization summary.
   */
  revokeOwnDevice(reason?: string): Promise<CloudOrgConnectionSummary> {
    return this.mutate(async () => {
      const { client, deviceToken, member } = await this.requireEnrolledDeviceLocked()
      await this.callAdmin(() => client.revokeOwnDevice(deviceToken, member.deviceId, reason))
      await this.clearOrgDeviceSecretsLocked()
      const { orgMember: _m, pendingEnrollment: _p, ...rest } = this.state
      this.state = { ...rest, schemaVersion: 2 }
      await this.persist()
      return this.snapshotOrgConnectionLocked()
    })
  }

  /**
   * Disconnect the local Desktop from the current organization, clearing stored device credentials
   * while preserving local authoring profiles, standing teams, and any saved publish draft.
   *
   * @returns Updated disconnected organization summary.
   */
  disconnectOrgConnection(): Promise<CloudOrgConnectionSummary> {
    return this.mutate(async () => {
      await this.clearOrgDeviceSecretsLocked()
      const { orgMember: _m, pendingEnrollment: _p, ...rest } = this.state
      this.state = { ...rest, schemaVersion: 2 }
      await this.persist()
      return this.snapshotOrgConnectionLocked()
    })
  }

  /**
   * Save a local cloud-publishing draft so a user who initiates publishing before joining an
   * organization returns directly to their chosen employee or standing team after connecting.
   *
   * @param rawDraft - Selected local entity, optional workspace, files, and audience scope.
   * @returns Updated organization summary carrying the saved draft.
   */
  savePublishDraft(rawDraft: CloudPublishDraft): Promise<CloudOrgConnectionSummary> {
    return this.mutate(async () => {
      const draft = cloudPublishDraftSchema.parse(rawDraft)
      if (draft.sourceKind === 'workflow' && draft.workflowTarget === undefined) {
        throw new RemoteError('desktopIm/cloud-invalid-input', 'Workflow draft requires workflowTarget', {})
      }
      if (draft.sourceKind !== 'workflow' && draft.workflowTarget !== undefined) {
        throw new RemoteError('desktopIm/cloud-invalid-input', 'workflowTarget is only allowed on workflow drafts', {})
      }
      this.state = { ...this.state, schemaVersion: 2, draft }
      await this.persist()
      return this.snapshotOrgConnectionLocked()
    })
  }

  /**
   * Clear any saved local cloud-publishing draft.
   *
   * @returns Updated organization summary with `draft: null`.
   */
  clearPublishDraft(): Promise<CloudOrgConnectionSummary> {
    return this.mutate(async () => {
      const { draft: _d, ...rest } = this.state
      this.state = { ...rest, schemaVersion: 2 }
      await this.persist()
      return this.snapshotOrgConnectionLocked()
    })
  }

  /**
   * Safely enumerate candidate files inside a local workspace directory for the interactive
   * release file picker and upload preview (rejecting symlinks, escapes, binary/NUL bytes,
   * and oversized files against active Linux limits).
   *
   * @param workspaceDir - Absolute local workspace directory path.
   * @returns Bounded list of workspace file candidates with byte sizes and SHA-256 digests.
   */
  listWorkspaceReleaseFiles(workspaceDir: string): Promise<WorkspaceReleaseFileListResult> {
    return this.mutate(async () => {
      if (!isAbsolute(workspaceDir)) {
        throw new RemoteError('desktopIm/cloud-invalid-input', 'Workspace folder path must be absolute', {})
      }
      const canonicalRoot = await realpath(workspaceDir).catch(() => {
        throw new RemoteError('desktopIm/cloud-invalid-input', `Workspace folder '${workspaceDir}' does not exist`, {})
      })
      const rootStat = await stat(canonicalRoot)
      if (!rootStat.isDirectory()) {
        throw new RemoteError('desktopIm/cloud-invalid-input', `Workspace path '${workspaceDir}' is not a directory`, {})
      }
      const maxFileBytes = this.state.lastCapabilities?.limits.maxFileBytes ?? 512 * 1024
      const MAX_ENTRIES = 200
      const MAX_DEPTH = 5
      const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'target', '.next', '.turbo', '.memory'])
      const files: WorkspaceReleaseFileCandidate[] = []
      let truncated = false

      const walk = async (dir: string, depth: number): Promise<void> => {
        if (depth > MAX_DEPTH || files.length >= MAX_ENTRIES) {
          if (files.length >= MAX_ENTRIES) truncated = true
          return
        }
        const entries = await readdir(dir, { withFileTypes: true })
        entries.sort((a, b) => a.name.localeCompare(b.name))
        for (const entry of entries) {
          if (files.length >= MAX_ENTRIES) {
            truncated = true
            return
          }
          if (entry.name.startsWith('.') && entry.name !== '.env.example') continue
          const full = join(dir, entry.name)
          const relRaw = relative(canonicalRoot, full)
          const relPosix = sep === '\\' ? relRaw.replaceAll('\\', '/') : relRaw
          const st = await lstat(full).catch(() => undefined)
          if (!st) continue
          if (st.isSymbolicLink()) {
            files.push({
              relativePath: relPosix,
              bytes: 0,
              sha256: null,
              selectable: false,
              reason: 'symlink_not_allowed',
            })
            continue
          }
          if (st.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) continue
            await walk(full, depth + 1)
            continue
          }
          if (!st.isFile()) continue
          if (!isSafeRelativeReleasePath(relPosix)) {
            files.push({
              relativePath: relPosix,
              bytes: st.size,
              sha256: null,
              selectable: false,
              reason: 'unsafe_relative_path',
            })
            continue
          }
          if (st.size > maxFileBytes) {
            files.push({
              relativePath: relPosix,
              bytes: st.size,
              sha256: null,
              selectable: false,
              reason: `exceeds_max_file_bytes:${maxFileBytes}`,
            })
            continue
          }
          const buf = await readFile(full)
          if (buf.includes(0)) {
            files.push({
              relativePath: relPosix,
              bytes: buf.length,
              sha256: null,
              selectable: false,
              reason: 'binary_file_not_supported',
            })
            continue
          }
          const sha256 = createHash('sha256').update(buf).digest('hex')
          files.push({
            relativePath: relPosix,
            bytes: buf.length,
            sha256,
            selectable: true,
          })
        }
      }

      await walk(canonicalRoot, 0)
      return { workspaceDir: canonicalRoot, files, truncated }
    })
  }

  /**
   * Submit an immutable candidate release into Linux's durable publication approval inbox using
   * the enrolled member device credential (works completely without Feishu). Enforces narrowest
   * default audience and explicit confirmation for `organization_wide` scope.
   *
   * @param rawInput - Local candidate selection, workspace files, audience scope, and confirmation flag.
   * @returns Created publication request, staged revision, validation report, and idempotency flag.
   */
  submitPublicationRequest(rawInput: CloudPublicationRequestSubmitInput): Promise<CloudPublicationRequestSubmitResult> {
    return this.mutate(async () => {
      const input = parseReviewedInput(cloudPublicationRequestSubmitInputSchema, rawInput)
      if (input.audienceScope === 'organization_wide' && !input.organizationWideConfirmed) {
        throw new RemoteError(
          'desktopIm/cloud-invalid-input',
          'Organization-wide publication scope requires explicit confirmation before submission',
          {},
        )
      }
      const { client, deviceToken, member } = await this.requireEnrolledDeviceLocked()
      const { derived, verifiedFiles } = await this.reviewedRelease(input)
      const localDisclosure = await this.enforceLocalDisclosureBeforeTransfer({
        route: 'employee_attachment',
        workspaceDir: input.workspaceDir,
        destinationProjectCode: derived.manifest.projectCode,
        destinationAudienceScope: input.audienceScope,
        manifestDigest: derived.validation.manifestDigest,
        files: verifiedFiles,
        renewedReviewApprovalId: input.renewedReviewApprovalId,
        explicitReleaseApprovalId: input.explicitReleaseApprovalId,
        explicitReleaseApprovalIds: input.explicitReleaseApprovalIds,
        fileDisclosures: input.fileDisclosures,
      })
      const includeCapabilityDetails = this.supportsManifestV3()
      let submissionRequestId = input.submissionRequestId
      if (input.reusePending) {
        const inbox = await this.callAdmin(() => client.listPublicationRequests(deviceToken, {
          status: 'pending',
          ...(includeCapabilityDetails ? { includeCapabilityDetails: true } : {}),
        }))
        const pending = inbox.requests.find(request =>
          request.authorDeviceId === member.deviceId && request.authorMemberId === member.memberId
          && request.manifestDigest === derived.validation.manifestDigest && request.audienceScope === input.audienceScope
          && (!input.baseActiveRevisionId || request.baseActiveRevisionId === input.baseActiveRevisionId))
        if (pending) submissionRequestId = pending.submissionRequestId
      }
      const includeConnectorDetails = this.supportsManifestV5()
      const includeProjectDetails = this.supportsManifestV6()
      const submitted = await this.callAdmin(() => client.submitPublicationRequest(deviceToken, {
        submissionRequestId: submissionRequestId ?? randomUUID(),
        manifest: derived.manifest,
        files: verifiedFiles,
        ...(localDisclosure.fileDisclosures.size > 0 ? { fileDisclosures: localDisclosure.fileDisclosures } : {}),
        audienceScope: input.audienceScope,
        organizationWideConfirmed: input.organizationWideConfirmed,
        ...(input.baseActiveRevisionId !== undefined ? { baseActiveRevisionId: input.baseActiveRevisionId } : {}),
        ...(includeCapabilityDetails ? { includeCapabilityDetails: true } : {}),
        ...(includeConnectorDetails ? { includeConnectorDetails: true } : {}),
        ...(includeProjectDetails ? { includeProjectDetails: true } : {}),
      }))
      const { draft: _d, ...rest } = this.state
      this.state = { ...rest, schemaVersion: 2 }
      await this.persist()
      return submitted
    })
  }

  private async enforceLocalDisclosureBeforeTransfer(input: {
    readonly route: 'direct_publication' | 'employee_attachment'
    readonly workspaceDir: string
    readonly destinationProjectCode: string
    readonly destinationAudienceScope: CloudAudienceScope
    readonly manifestDigest: string
    readonly files: ReadonlyMap<string, Buffer>
    readonly renewedReviewApprovalId?: string | undefined
    readonly explicitReleaseApprovalId?: string | undefined
    readonly explicitReleaseApprovalIds?: readonly string[] | undefined
    readonly fileDisclosures?: Readonly<Record<string, {
      readonly [K in keyof DisclosureMetadata]?: DisclosureMetadata[K] | undefined
    }>> | undefined
  }): Promise<{
    readonly manifestDisclosure: Partial<DisclosureMetadata> | undefined
    readonly fileDisclosures: ReadonlyMap<string, Partial<DisclosureMetadata>>
  }> {
    const scopeRank: Record<CloudAudienceScope, number> = {
      narrow: 1,
      project_members: 2,
      organization_wide: 3,
    }
    const narrowestScope = (
      ...scopes: readonly (CloudAudienceScope | undefined)[]
    ): CloudAudienceScope | undefined => {
      let best: CloudAudienceScope | undefined
      for (const candidate of scopes) {
        if (candidate === undefined) continue
        if (best === undefined || scopeRank[candidate] < scopeRank[best]) {
          best = candidate
        }
      }
      return best
    }
    const fileDigests = Array.from(input.files, ([relativePath, buffer]) => ({
      relativePath,
      sha256: createHash('sha256').update(buffer).digest('hex'),
    }))
    const evidence: LocalDisclosureEvidence = this.owner.inspectLocalDisclosureEvidence !== undefined
      ? await this.owner.inspectLocalDisclosureEvidence({
        workspacePath: input.workspaceDir,
        files: fileDigests,
      })
      : { workspacePersonalCredentialTainted: false, modifiedContinuationFiles: [] }
    const modifiedByRel = new Map(evidence.modifiedContinuationFiles.map(item => [item.relativePath, item]))
    const matchedByRel = new Map<string, Array<{
      readonly downloadedDigest: string
      readonly sourceProjectCode: string
      readonly sourceAudienceScope: CloudAudienceScope
      readonly modified: boolean
    }>>()
    for (const item of evidence.matchedContinuationFiles ?? []) {
      const list = matchedByRel.get(item.relativePath) ?? []
      list.push(item)
      matchedByRel.set(item.relativePath, list)
    }
    const hasPerFileMatches = evidence.matchedContinuationFiles !== undefined
    const resolvedFileDisclosures = new Map<string, Partial<DisclosureMetadata>>()
    const nonEmptyApprovalVerifier = (id: string): boolean => id.trim().length > 0

    let anyModified = evidence.modifiedContinuationFiles.length > 0
    let anyPersonal = evidence.workspacePersonalCredentialTainted
    let singleFileSourceScope: CloudAudienceScope | undefined
    let singleFileSourceOrigins: readonly DisclosureSourceOrigin[] = []
    let firstFileRenewedId = input.renewedReviewApprovalId
    let firstFileExplicitId = input.explicitReleaseApprovalId
    const aggregatedExplicitIds = new Set<string>(
      (input.explicitReleaseApprovalIds ?? []).map(id => id.trim()).filter(id => id.length > 0),
    )
    const aggregatedSourceDigests = new Set<string>(fileDigests.map(f => f.sha256))

    for (const file of fileDigests) {
      const mod = modifiedByRel.get(file.relativePath)
      const fileMatches = matchedByRel.get(file.relativePath) ?? []
      const callerDisc = input.fileDisclosures?.[file.relativePath]
      const isPersonal = evidence.workspacePersonalCredentialTainted
        || callerDisc?.containsPersonalConnectorOutput === true
        || callerDisc?.origin === 'personal_connector'
      const isModified = mod !== undefined
        || fileMatches.some(item => item.modified)
        || callerDisc?.locallyModifiedContinuation === true
      const isMatchedContinuation = isModified || fileMatches.length > 0
      const fileSourceOrigins = mergeDisclosureSourceOrigins([
        ...(mod !== undefined
          ? [{ projectCode: mod.sourceProjectCode, audienceScope: mod.sourceAudienceScope }]
          : []),
        ...fileMatches.map(item => ({
          projectCode: item.sourceProjectCode,
          audienceScope: item.sourceAudienceScope,
        })),
        ...(callerDisc?.sourceOrigins ?? []),
      ])
      const fileSourceScope = narrowestScope(
        mod?.sourceAudienceScope,
        ...fileSourceOrigins.map(item => item.audienceScope),
        !hasPerFileMatches ? evidence.restrictedSourceAudienceScope : undefined,
        callerDisc?.sourceAudienceScope,
      )
      if (isPersonal) anyPersonal = true
      if (isModified) anyModified = true
      if (fileDigests.length === 1) {
        singleFileSourceScope = fileSourceScope
        singleFileSourceOrigins = fileSourceOrigins
      }
      const renewedId = callerDisc?.renewedReviewApprovalId ?? input.renewedReviewApprovalId
      const explicitId = callerDisc?.explicitReleaseApprovalId ?? input.explicitReleaseApprovalId
      const fileExplicitIds = [...new Set([
        ...(callerDisc?.explicitReleaseApprovalIds ?? []),
        ...(input.explicitReleaseApprovalIds ?? []),
      ].map(id => id.trim()).filter(id => id.length > 0))]
      if (firstFileRenewedId === undefined && renewedId !== undefined) firstFileRenewedId = renewedId
      if (firstFileExplicitId === undefined && explicitId !== undefined) firstFileExplicitId = explicitId
      for (const id of fileExplicitIds) aggregatedExplicitIds.add(id)
      const fileSourceDigests = [
        file.sha256,
        ...(mod !== undefined ? [mod.downloadedDigest] : []),
        ...fileMatches.map(item => item.downloadedDigest),
        ...(callerDisc?.sourceDigests ?? []),
      ]
      for (const digest of fileSourceDigests) aggregatedSourceDigests.add(digest)
      const origin = isPersonal
        ? 'personal_connector'
        : isMatchedContinuation
          ? 'continuation_artifact'
          : (callerDisc?.origin ?? 'local_authored')
      const fileMeta = disclosureMetadataSchema.parse({
        origin,
        containsPersonalConnectorOutput: isPersonal,
        locallyModifiedContinuation: isModified,
        ...(fileSourceScope !== undefined ? { sourceAudienceScope: fileSourceScope } : {}),
        ...(fileSourceOrigins.length > 0 ? { sourceOrigins: [...fileSourceOrigins] } : {}),
        sourceDigests: [...new Set(fileSourceDigests)],
        ...(renewedId !== undefined
          ? {
            renewedReviewApprovalId: renewedId,
            renewedReviewBoundDigest: callerDisc?.renewedReviewBoundDigest ?? file.sha256,
          }
          : {}),
        ...(explicitId !== undefined ? { explicitReleaseApprovalId: explicitId } : {}),
        ...(fileExplicitIds.length > 0 ? { explicitReleaseApprovalIds: fileExplicitIds } : {}),
      })
      const fileDecision = evaluateDisclosurePolicy({
        route: 'employee_attachment',
        contentDigest: file.sha256,
        destinationProjectCode: input.destinationProjectCode,
        destinationAudienceScope: input.destinationAudienceScope,
        metadata: fileMeta,
        verifyRenewedReviewApproval: nonEmptyApprovalVerifier,
        verifyExplicitReleaseApproval: nonEmptyApprovalVerifier,
      })
      if (!fileDecision.allowed) {
        const err = new RemoteError('desktopIm/cloud-invalid-input', fileDecision.reason, {})
        throw Object.assign(err, { code: fileDecision.code })
      }
      const needsWireDisclosure = isPersonal
        || isMatchedContinuation
        || fileSourceScope !== undefined
        || fileSourceOrigins.length > 0
        || renewedId !== undefined
        || explicitId !== undefined
        || fileExplicitIds.length > 0
        || callerDisc !== undefined
      if (needsWireDisclosure) {
        resolvedFileDisclosures.set(file.relativePath, fileMeta)
      }
    }

    let manifestDisclosure: Partial<DisclosureMetadata> | undefined
    if (input.route === 'direct_publication') {
      const soleFileSha = fileDigests.length === 1 ? fileDigests[0]?.sha256 : undefined
      const directBoundDigest = firstFileRenewedId !== undefined
        ? (soleFileSha ?? input.manifestDigest)
        : undefined
      const directExplicitIds = [...aggregatedExplicitIds]
      // For multi-file releases, every attached file already passed per-file `employee_attachment`
      // verification with its own origins and approvals; carry single-file origins on the manifest
      // when there is one file so single-file approvals bind identically on `direct_publication`.
      const directSourceScope = fileDigests.length === 1
        ? singleFileSourceScope
        : (!hasPerFileMatches ? evidence.restrictedSourceAudienceScope : undefined)
      const directSourceOrigins = fileDigests.length === 1 ? singleFileSourceOrigins : []
      const directMeta = disclosureMetadataSchema.parse({
        origin: anyPersonal
          ? 'personal_connector'
          : anyModified
            ? 'continuation_artifact'
            : 'local_authored',
        containsPersonalConnectorOutput: anyPersonal,
        locallyModifiedContinuation: anyModified,
        ...(directSourceScope !== undefined ? { sourceAudienceScope: directSourceScope } : {}),
        ...(directSourceOrigins.length > 0 ? { sourceOrigins: [...directSourceOrigins] } : {}),
        sourceDigests: [...aggregatedSourceDigests],
        ...(firstFileRenewedId !== undefined
          ? {
            renewedReviewApprovalId: firstFileRenewedId,
            renewedReviewBoundDigest: directBoundDigest,
          }
          : {}),
        ...(firstFileExplicitId !== undefined ? { explicitReleaseApprovalId: firstFileExplicitId } : {}),
        ...(directExplicitIds.length > 0 ? { explicitReleaseApprovalIds: directExplicitIds } : {}),
      })
      const directDecision = evaluateDisclosurePolicy({
        route: 'direct_publication',
        contentDigest: directBoundDigest ?? input.manifestDigest,
        destinationProjectCode: input.destinationProjectCode,
        destinationAudienceScope: input.destinationAudienceScope,
        metadata: directMeta,
        verifyRenewedReviewApproval: nonEmptyApprovalVerifier,
        verifyExplicitReleaseApproval: nonEmptyApprovalVerifier,
      })
      if (!directDecision.allowed) {
        const err = new RemoteError('desktopIm/cloud-invalid-input', directDecision.reason, {})
        throw Object.assign(err, { code: directDecision.code })
      }
      if (
        anyPersonal
        || anyModified
        || directSourceScope !== undefined
        || directSourceOrigins.length > 0
        || firstFileRenewedId !== undefined
        || firstFileExplicitId !== undefined
        || directExplicitIds.length > 0
      ) {
        manifestDisclosure = directMeta
      }
    }

    return {
      manifestDisclosure,
      fileDisclosures: resolvedFileDisclosures,
    }
  }

  private async reviewedRelease(input: z.output<typeof cloudPublicationRequestSubmitInputSchema>) {
    indexReviewedFileEvidence(input.selectedRelativePaths, input.reviewedFiles)
    const { derived } = await this.deriveFromLocalAuthoringLocked(input)
    if (input.expectedManifestDigest !== undefined && input.expectedManifestDigest !== derived.validation.manifestDigest) {
      throw new RemoteError('desktopIm/cloud-reviewed-files-mismatch', 'The release changed after review. Review the current release before submitting.', {})
    }
    const verifiedFiles = verifyReviewedFilesAgainstDerivedPayload(
      input.selectedRelativePaths,
      input.reviewedFiles,
      derived,
    )
    if (!derived.validation.ok) {
      throw new RemoteError(
        'desktopIm/cloud-invalid-input',
        `Desktop preflight found ${derived.validation.issues.filter(i => i.severity === 'error').length} blocking issue(s); resolve before submitting`,
        {},
      )
    }
    return { derived, verifiedFiles }
  }

  /**
   * Return the shared-employee catalog visible to the connected member.
   *
   * @returns Tenant shared-employee catalog and direct-publishing flag.
   */
  async listSharedEmployees(): Promise<z.output<typeof sharedEmployeeCatalogSchema>> {
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    return this.callAdmin(async () => sharedEmployeeCatalogSchema.parse(await client.sharedEmployeeRequest(deviceToken, 'employees/list', {})))
  }

  /**
   * Publish only the locally reviewed employee revision to the whole organization.
   *
   * @param rawInput - Selected local employee revision, reviewed files, and confirmed audience.
   * @returns Active published shared-employee revision metadata.
   */
  publishSharedEmployee(rawInput: CloudPublicationRequestSubmitInput): Promise<z.output<typeof sharedEmployeePublishResultSchema>> {
    return this.mutate(async () => {
      const input = parseReviewedInput(cloudPublicationRequestSubmitInputSchema, rawInput)
      if (input.webGrants !== undefined && seatRequestsOptionalWebGrants({ webGrants: input.webGrants })) {
        throw new RemoteError(
          'desktopIm/cloud-invalid-input',
          'Optional public web capabilities require reviewed publication and administrator approval; member direct publishing stays tool-free',
          {},
        )
      }
      if (input.connectorGrants !== undefined && seatRequestsConnectorGrants({ connectorGrants: input.connectorGrants })) {
        throw new RemoteError(
          'desktopIm/cloud-invalid-input',
          'Institution business connector capabilities require reviewed publication and administrator approval; member direct publishing stays tool-free',
          {},
        )
      }
      if (input.sourceKind !== 'employee' || input.audienceScope !== 'organization_wide'
        || !input.organizationWideConfirmed || !input.expectedManifestDigest) {
        throw new RemoteError('desktopIm/cloud-invalid-input', 'Confirm the reviewed employee release for the organization', {})
      }
      const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
      const { derived, verifiedFiles } = await this.reviewedRelease(input)
      const localDisclosure = await this.enforceLocalDisclosureBeforeTransfer({
        route: 'direct_publication',
        workspaceDir: input.workspaceDir,
        destinationProjectCode: derived.manifest.projectCode,
        destinationAudienceScope: 'organization_wide',
        manifestDigest: derived.validation.manifestDigest,
        files: verifiedFiles,
        renewedReviewApprovalId: input.renewedReviewApprovalId,
        explicitReleaseApprovalId: input.explicitReleaseApprovalId,
        explicitReleaseApprovalIds: input.explicitReleaseApprovalIds,
        fileDisclosures: input.fileDisclosures,
      })
      const files = Array.from(verifiedFiles, ([relativePath, buffer]) => {
        const fileDisclosure = localDisclosure.fileDisclosures.get(relativePath)
        return {
          relativePath,
          contentBase64: buffer.toString('base64'),
          ...(fileDisclosure !== undefined ? { disclosure: fileDisclosure } : {}),
        }
      })
      const published = await this.callAdmin(async () => sharedEmployeePublishResultSchema.parse(await client.sharedEmployeeRequest(
        deviceToken,
        'employees/publish',
        {
          manifest: derived.manifest,
          files,
          ...(localDisclosure.manifestDisclosure !== undefined ? { disclosure: localDisclosure.manifestDisclosure } : {}),
        },
      )))
      const { draft: _draft, ...rest } = this.state
      this.state = rest
      await this.persist()
      return published
    })
  }

  /**
   * Load conversation titles for the enrolled member.
   *
   * @param employeeId - Shared employee identifier.
   * @returns Member-owned conversation summaries.
   */
  async listSharedEmployeeChats(employeeId: string): Promise<z.output<typeof sharedEmployeeChatsSchema>> {
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    return this.callAdmin(async () => sharedEmployeeChatsSchema.parse(await client.sharedEmployeeRequest(deviceToken, 'shared/chat/list', { employeeId })))
  }

  /**
   * Read the selected private conversation from Linux.
   *
   * @param rawInput - Employee and conversation identifiers.
   * @returns Completed turns from the member's private conversation.
   */
  async readSharedEmployeeChat(rawInput: ReadSharedEmployeeChat): Promise<z.output<typeof sharedEmployeeChatSchema>> {
    const input = readSharedEmployeeChatSchema.parse(rawInput)
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    return this.callAdmin(async () => sharedEmployeeChatSchema.parse(await client.sharedEmployeeRequest(deviceToken, 'shared/chat/read', input)))
  }

  /**
   * Execute a member-authored turn on the connected Linux runtime.
   *
   * @param rawInput - Conversation target, message text, and idempotent request ID.
   * @returns Updated private conversation transcript.
   */
  async sendSharedEmployeeMessage(rawInput: SendSharedEmployeeMessage): Promise<z.output<typeof sharedEmployeeChatSchema>> {
    const input = sendSharedEmployeeMessageSchema.parse(rawInput)
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    return this.callAdmin(async () => sharedEmployeeChatSchema.parse(await client.sharedEmployeeRequest(deviceToken, 'shared/chat/send', input)))
  }

  /**
   * List durable publication requests from Linux's server-backed inbox using the enrolled member
   * device credential (works completely without Feishu and computes pending count on reconnect).
   *
   * @param filter - Optional status filter or search query (including request ID).
   * @returns Pending count, admin role flag, total count, and full request summaries.
   */
  listPublicationRequests(filter?: {
    readonly status?: CloudPublicationRequestClient['status'] | undefined
    readonly query?: string | undefined
  }): Promise<CloudPublicationInboxResult> {
    return this.mutate(async () => {
      const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
      const includeCapabilityDetails = this.supportsManifestV3()
      const includeConnectorDetails = this.supportsManifestV5()
      const listed = await this.callAdmin(() => client.listPublicationRequests(deviceToken, {
        ...(filter ?? {}),
        ...(includeCapabilityDetails ? { includeCapabilityDetails: true } : {}),
        ...(includeConnectorDetails ? { includeConnectorDetails: true } : {}),
      }))
      return {
        tenantId: this.state.tenantId ?? listed.requests[0]?.tenantId ?? 'unknown',
        organizationName: this.state.organizationName ?? null,
        isHostAdmin: listed.isHostAdmin,
        pendingCount: listed.pendingCount,
        totalCount: listed.requests.length,
        requests: [...listed.requests],
      }
    })
  }

  /**
   * Look up a single publication request by exact request ID from Linux's durable inbox
   * (enables direct `requestId` lookup from Feishu DM alerts or Desktop search without Feishu APIs).
   *
   * @param requestId - Publication request ID.
   * @returns Exact publication request record including diff summary and notification states.
   */
  getPublicationRequest(requestId: string): Promise<CloudPublicationRequestClient> {
    return this.mutate(async () => {
      const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
      const includeCapabilityDetails = this.supportsManifestV3()
      const includeConnectorDetails = this.supportsManifestV5()
      return this.callAdmin(() => client.getPublicationRequest(
        deviceToken,
        requestId,
        includeCapabilityDetails || includeConnectorDetails
          ? {
            ...(includeCapabilityDetails ? { includeCapabilityDetails: true } : {}),
            ...(includeConnectorDetails ? { includeConnectorDetails: true } : {}),
          }
          : undefined,
      ))
    })
  }

  /**
   * Query live public web readiness, active employee effective grants, monotonic authorization
   * sequence, and active capability disablements from Linux. Returns `null` when disconnected
   * or when speaking to an older Linux resident service without the capability status endpoint.
   *
   * @returns Authenticated capability status snapshot, or `null` when unsupported or disconnected.
   */
  getCapabilityStatus(): Promise<CloudCapabilityStatusClient | null> {
    return this.mutate(() => this.fetchLiveCapabilityStatusLocked())
  }

  /**
   * List authorized cloud tasks visible to the enrolled organization device (independent of static Team Room config).
   *
   * @param filter - Optional project code filter.
   * @returns Authorized task progress, attachments, and deliverables.
   */
  async listCloudTasks(filter?: { readonly projectCode?: string | undefined }): Promise<readonly CloudAuthorizedTaskClient[]> {
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    const tasks = await this.callAdmin(() => client.listCloudTasks(deviceToken, filter))
    return z.array(cloudAuthorizedTaskClientSchema).parse(tasks)
  }

  /**
   * Retrieve live progress, attachments, and deliverables for one authorized cloud task.
   *
   * @param taskId - Cloud task identifier.
   * @returns Authorized cloud task view.
   */
  async getCloudTask(taskId: string): Promise<CloudAuthorizedTaskClient> {
    const trimmed = taskId.trim()
    if (!trimmed) throw new RemoteError('desktopIm/cloud-invalid-input', 'taskId is required', {})
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    const task = await this.callAdmin(() => client.getCloudTask(deviceToken, trimmed))
    return cloudAuthorizedTaskClientSchema.parse(task)
  }

  /**
   * Read the truthful Linux Phase C capability readiness snapshot for the enrolled organization device.
   *
   * @returns Verified Phase C capability readiness snapshot.
   */
  async getCloudPhaseCReadiness(): Promise<CloudPhaseCReadinessClient> {
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    const readiness = await this.callAdmin(() => client.getOrgPhaseCReadiness(deviceToken))
    return cloudPhaseCReadinessClientSchema.parse(readiness)
  }

  /**
   * List durable follow-up clarifications visible to the enrolled organization member.
   *
   * @param filter - Optional project, task, or clarification state filter.
   * @returns Matching saved clarification records.
   */
  async listCloudClarifications(filter?: {
    readonly projectCode?: string | undefined
    readonly taskId?: string | undefined
    readonly state?: 'pending' | 'answered' | 'expired' | 'cancelled' | undefined
  }): Promise<readonly CloudClarificationClient[]> {
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    const clarifications = await this.callAdmin(() => client.listCloudClarifications(deviceToken, filter))
    return z.array(cloudClarificationClientSchema).parse(clarifications)
  }

  /**
   * Submit an authenticated answer from the authorized asker to resume a paused cloud task.
   *
   * @param input - Clarification UUID and non-empty answer text.
   * @returns Updated clarification record and resumed task execution status.
   */
  async answerCloudClarification(input: {
    readonly clarificationId: string
    readonly answerText: string
  }): Promise<CloudClarificationAnswerResultClient> {
    const clarificationId = z.uuid().parse(input.clarificationId)
    const answerText = input.answerText.trim()
    if (!answerText) throw new RemoteError('desktopIm/cloud-invalid-input', 'answerText is required', {})
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    const result = await this.callAdmin(() => client.answerCloudClarification(deviceToken, { clarificationId, answerText }))
    return cloudClarificationAnswerResultClientSchema.parse(result)
  }

  /**
   * List durable cloud schedules visible to the enrolled organization member.
   *
   * @param filter - Optional project or lifecycle state filter.
   * @returns Matching schedules.
   */
  async listCloudSchedules(filter?: {
    readonly projectCode?: string | undefined
    readonly state?: 'active' | 'paused' | 'stopped' | 'completed' | undefined
  }): Promise<readonly CloudScheduleClient[]> {
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    const listed = await this.callAdmin(() => client.listOrgSchedules(deviceToken, filter))
    return z.array(cloudScheduleClientSchema).parse(listed.schedules)
  }

  /**
   * Read one cloud schedule and its ordered occurrence history.
   *
   * @param scheduleRuleId - Schedule UUID.
   * @returns Schedule record and occurrence history.
   */
  async getCloudSchedule(scheduleRuleId: string): Promise<{
    readonly schedule: CloudScheduleClient
    readonly occurrences: readonly CloudScheduleOccurrenceClient[]
  }> {
    const id = z.uuid().parse(scheduleRuleId)
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    const detail = await this.callAdmin(() => client.getOrgSchedule(deviceToken, id))
    return {
      schedule: cloudScheduleClientSchema.parse(detail.schedule),
      occurrences: z.array(cloudScheduleOccurrenceClientSchema).parse(detail.occurrences),
    }
  }

  /**
   * List durable scheduled execution & delivery occurrences visible to the enrolled member.
   *
   * @param filter - Optional schedule, project, or delivery status filter.
   * @returns Matching occurrences ordered newest first.
   */
  async listCloudScheduleOccurrences(filter?: {
    readonly scheduleRuleId?: string | undefined
    readonly projectCode?: string | undefined
    readonly deliveryStatus?: 'pending' | 'sent' | 'platform_accepted' | 'uncertain' | 'suppressed' | 'failed' | undefined
  }): Promise<readonly CloudScheduleOccurrenceClient[]> {
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    const listed = await this.callAdmin(() => client.listOrgScheduleOccurrences(deviceToken, filter))
    return z.array(cloudScheduleOccurrenceClientSchema).parse(listed.occurrences)
  }

  /**
   * Read non-secret DingTalk channel status, verified participants, and bound group routes.
   *
   * @returns DingTalk channel status snapshot.
   */
  async getCloudDingTalkStatus(): Promise<CloudDingTalkOrgStatusClient> {
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    const status = await this.callAdmin(() => client.getOrgDingTalkStatus(deviceToken))
    return cloudDingTalkOrgStatusClientSchema.parse(status)
  }

  /**
   * List immutable versioned artifacts visible to the enrolled organization device.
   *
   * @param filter - Optional taskId or projectCode filter.
   * @returns Authorized artifact versions.
   */
  async listCloudArtifacts(filter?: {
    readonly taskId?: string | undefined
    readonly projectCode?: string | undefined
  }): Promise<readonly CloudArtifactVersionClient[]> {
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    return this.callAdmin(() => client.listCloudArtifacts(deviceToken, filter))
  }

  /**
   * Perform digest-verified chunked download and atomic local import of an authorized cloud
   * artifact into a user-owned local folder for Desktop continuation (strictly local; never syncs
   * edits back to Linux), and durably persist the immutable `CloudContinuationReference` in Desktop state.
   *
   * @param rawInput - Task ID, artifact UUID, version, expected SHA-256, destination directory, optional file name, and collision policy.
   * @returns Persisted local continuation record including imported path, SHA-256 digest, and continuation UUID.
   */
  async importCloudArtifact(rawInput: CloudArtifactImportInput): Promise<CloudArtifactImportResult> {
    const input = cloudArtifactImportInputSchema.parse(rawInput)
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    const reference = await this.callAdmin(() => downloadAndImportCloudArtifact({
      taskId: input.taskId,
      artifactId: input.artifactId,
      version: input.version,
      expectedSha256: input.expectedSha256,
      destinationDir: input.targetDirectory,
      ...(input.fileName !== undefined ? { targetFileName: input.fileName } : {}),
      collisionPolicy: input.collisionPolicy,
      fetchChunk: params => client.readCloudArtifactChunk(deviceToken, params),
    }))
    const parsedRef = cloudContinuationReferenceClientSchema.parse({
      ...reference,
      sourceAudienceScope: reference.sourceAudienceScope ?? 'narrow',
    })
    const record: StoredCloudContinuation = storedCloudContinuationSchema.parse({
      ...parsedRef,
      continuationId: randomUUID(),
      localWorkspaceId: null,
      localSessionId: null,
      localSessionTitle: null,
      localLinkedAt: null,
    })
    return this.mutate(async () => {
      const next = [record, ...this.state.continuations].slice(0, MAX_STORED_CLOUD_CONTINUATIONS)
      this.state = {
        ...this.state,
        schemaVersion: 2,
        continuations: next,
      }
      await this.persist()
      return cloudContinuationRecordClientSchema.parse({
        ...record,
        importedFileAvailable: true,
        localSessionAvailable: false,
      })
    })
  }

  /**
   * List durably persisted local continuation records surviving UI unmount and Desktop reload,
   * annotating whether each imported local file and linked local Session are currently usable.
   *
   * @param filter - Optional taskId or projectCode filter.
   * @returns Persisted local continuation records newest-first.
   */
  async listCloudContinuations(filter?: {
    readonly taskId?: string | undefined
    readonly projectCode?: string | undefined
  }): Promise<readonly CloudContinuationRecordClient[]> {
    const snapshot = await this.mutate(() => [...this.state.continuations])
    const filtered = snapshot.filter((entry) => {
      if (filter?.taskId !== undefined && entry.taskId !== filter.taskId) return false
      if (filter?.projectCode !== undefined && entry.projectCode !== filter.projectCode) return false
      return true
    })
    return Promise.all(filtered.map(entry => this.describeContinuationAvailability(entry)))
  }

  /**
   * Verify a persisted local continuation record before starting or reopening its local Desktop
   * Session. Rejects missing records, missing or symlinked files, and digest drift before initial link.
   *
   * @param continuationId - Persisted continuation UUID.
   * @returns Verified local continuation record with current file and session availability.
   */
  async verifyCloudContinuation(continuationId: string): Promise<CloudContinuationRecordClient> {
    const id = z.uuid().parse(continuationId)
    const stored = await this.mutate(() => this.state.continuations.find(entry => entry.continuationId === id))
    if (!stored) {
      throw new RemoteError('desktopIm/cloud-continuation-missing', `Local continuation '${id}' not found`, {})
    }
    const regularFile = await this.isRegularNonSymlinkFile(stored.importedPath)
    if (!regularFile) {
      throw new RemoteError(
        'desktopIm/cloud-continuation-corrupt',
        `Imported artifact file is unavailable or not a regular file: ${stored.importedPath}`,
        {},
      )
    }
    if (stored.localSessionId === null) {
      const bytes = await readFile(stored.importedPath)
      const actualSha = createHash('sha256').update(bytes).digest('hex')
      if (actualSha !== stored.sha256) {
        throw new RemoteError(
          'desktopIm/cloud-continuation-corrupt',
          `Imported artifact digest mismatch before local continuation handoff (expected ${stored.sha256.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
          {},
        )
      }
    }
    const localSessionAvailable = stored.localSessionId !== null
      ? await this.checkLocalSessionAvailable(stored.localSessionId)
      : false
    return cloudContinuationRecordClientSchema.parse({
      ...stored,
      importedFileAvailable: true,
      localSessionAvailable,
    })
  }

  /**
   * Durably link a verified persisted continuation record to its real local Desktop Workspace and
   * Session so the mapping survives reload and reopening.
   *
   * @param rawInput - Continuation UUID, local Workspace ID, local Session ID, and Session title.
   * @returns Updated persisted local continuation record.
   */
  linkCloudContinuationSession(rawInput: CloudContinuationLinkInput): Promise<CloudContinuationRecordClient> {
    const input = cloudContinuationLinkInputSchema.parse(rawInput)
    return this.mutate(async () => {
      const idx = this.state.continuations.findIndex(entry => entry.continuationId === input.continuationId)
      if (idx === -1) {
        throw new RemoteError(
          'desktopIm/cloud-continuation-missing',
          `Local continuation '${input.continuationId}' not found`,
          {},
        )
      }
      const existing = this.state.continuations[idx]
      if (!existing) {
        throw new RemoteError(
          'desktopIm/cloud-continuation-missing',
          `Local continuation '${input.continuationId}' not found`,
          {},
        )
      }
      const regularFile = await this.isRegularNonSymlinkFile(existing.importedPath)
      if (!regularFile) {
        throw new RemoteError(
          'desktopIm/cloud-continuation-corrupt',
          `Imported artifact file is unavailable: ${existing.importedPath}`,
          {},
        )
      }
      const sessionExists = await this.checkLocalSessionAvailable(input.localSessionId)
      if (!sessionExists) {
        throw new RemoteError(
          'desktopIm/cloud-continuation-session-missing',
          `Local continuation Session '${input.localSessionId}' does not exist on this Desktop host`,
          {},
        )
      }
      const updated: StoredCloudContinuation = storedCloudContinuationSchema.parse({
        ...existing,
        localWorkspaceId: input.localWorkspaceId,
        localSessionId: input.localSessionId,
        localSessionTitle: input.localSessionTitle,
        localLinkedAt: new Date().toISOString(),
      })
      const next = [...this.state.continuations]
      next[idx] = updated
      this.state = {
        ...this.state,
        schemaVersion: 2,
        continuations: next,
      }
      await this.persist()
      return cloudContinuationRecordClientSchema.parse({
        ...updated,
        importedFileAvailable: true,
        localSessionAvailable: true,
      })
    })
  }

  private async isRegularNonSymlinkFile(filePath: string): Promise<boolean> {
    try {
      const info = await lstat(filePath)
      return !info.isSymbolicLink() && info.isFile()
    } catch (_error: unknown) {
      return false
    }
  }

  private async checkLocalSessionAvailable(sessionId: string): Promise<boolean> {
    if (!this.owner.verifyLocalSessionExists) return true
    try {
      return await this.owner.verifyLocalSessionExists(sessionId)
    } catch (_error: unknown) {
      return false
    }
  }

  private async describeContinuationAvailability(
    entry: StoredCloudContinuation,
  ): Promise<CloudContinuationRecordClient> {
    const importedFileAvailable = await this.isRegularNonSymlinkFile(entry.importedPath)
    const localSessionAvailable = entry.localSessionId !== null
      ? await this.checkLocalSessionAvailable(entry.localSessionId)
      : false
    return cloudContinuationRecordClientSchema.parse({
      ...entry,
      importedFileAvailable,
      localSessionAvailable,
    })
  }

  /**
   * Submit a project-owner private-to-group publication request pinned to exact task, revision,
   * material digest or immutable artifact version, and bound group destination.
   *
   * @param rawInput - Task ID, destination group chat ID, payload kind, and text or artifact coordinates.
   * @returns Created durable project publication record and idempotency flag.
   */
  async requestCloudProjectPublication(rawInput: CloudProjectPublicationRequestInput): Promise<{
    readonly record: CloudProjectPublicationRecordClient
    readonly idempotentReplay: boolean
  }> {
    const input = cloudProjectPublicationRequestInputSchema.parse(rawInput)
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    const res = await this.callAdmin(() => client.requestProjectPublication(deviceToken, {
      clientRequestId: input.clientRequestId ?? randomUUID(),
      taskId: input.taskId,
      destinationChatId: input.destinationChatId,
      payloadKind: input.payloadKind,
      ...(input.summaryText !== undefined ? { summaryText: input.summaryText } : {}),
      ...(input.artifactId !== undefined ? { artifactId: input.artifactId } : {}),
      ...(input.artifactVersion !== undefined ? { artifactVersion: input.artifactVersion } : {}),
    }))
    return { record: res.record, idempotentReplay: res.deduplicated }
  }

  /**
   * List durable project-owner publication records where the enrolled member is requester or designated manager.
   *
   * @param filter - Optional project code or lifecycle state filter.
   * @returns Separate non-admin project publication inbox records.
   */
  async listCloudProjectPublications(filter?: {
    readonly projectCode?: string | undefined
    readonly state?: CloudProjectPublicationStateClient | undefined
  }): Promise<readonly CloudProjectPublicationRecordClient[]> {
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    const requestFilter = {
      ...(filter?.projectCode !== undefined ? { projectCode: filter.projectCode } : {}),
      ...(filter?.state !== undefined ? { status: filter.state } : {}),
      ...(this.supportsManifestV6() ? { includeProjectDetails: true } : {}),
    }
    const listed = await this.callAdmin(() => client.listProjectPublications(deviceToken, requestFilter))
    return listed.requests
  }

  /**
   * Look up a single durable project-owner publication record by UUID.
   *
   * @param publicationId - Project publication UUID.
   * @returns Durable publication record with viewer role.
   */
  async getCloudProjectPublication(publicationId: string): Promise<CloudProjectPublicationRecordClient> {
    const trimmed = publicationId.trim()
    if (!trimmed) throw new RemoteError('desktopIm/cloud-invalid-input', 'publicationId is required', {})
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    return this.callAdmin(() => client.getProjectPublication(deviceToken, trimmed, {
      ...(this.supportsManifestV6() ? { includeProjectDetails: true } : {}),
    }))
  }

  /**
   * Dispatch an approved project-owner publication to its bound Feishu group after live pre-send checks.
   *
   * @param publicationId - Project publication UUID.
   * @returns Updated durable publication record.
   */
  async dispatchCloudProjectPublication(publicationId: string): Promise<{ readonly record: CloudProjectPublicationRecordClient }> {
    const trimmed = publicationId.trim()
    if (!trimmed) throw new RemoteError('desktopIm/cloud-invalid-input', 'publicationId is required', {})
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    return this.callAdmin(() => client.dispatchProjectPublication(deviceToken, trimmed))
  }

  /**
   * Prepare pinned TLS metadata and a short-lived, single-use, exact-action-bound Ed25519 proof for
   * the native Rust broker's non-host project publication confirmation prompt
   * (`admin_broker_confirm_project_publication`).
   * Keeps the enrolled member's long-lived `deviceToken` and Ed25519 private key strictly inside
   * the Host credential boundary and never touches SSH host-admin sessions.
   *
   * @param rawInput - Publication UUID, exact intended action (`approve`/`reject`/`reconcile`), and optional reconcile coordinates.
   * @returns Live publication record, pinned TLS trust anchor, and single-use action-bound `actionProof`.
   */
  async prepareCloudProjectPublicationBroker(
    rawInput: CloudProjectPublicationBrokerPrepareInput,
  ): Promise<CloudProjectPublicationBrokerContext> {
    const input = cloudProjectPublicationBrokerPrepareInputSchema.parse(rawInput)
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    const endpointUrl = this.state.endpointUrl
    const caCertPem = this.state.caCertPem
    const serverCertSha256 = this.state.serverCertSha256
    if (!endpointUrl || !caCertPem || !serverCertSha256) {
      throw new RemoteError('desktopIm/cloud-not-configured', 'Pinned Linux TLS trust anchor is required for native confirmation', {})
    }
    const record = await this.callAdmin(() => client.getProjectPublication(deviceToken, input.publicationId, {
      ...(this.supportsManifestV6() ? { includeProjectDetails: true } : {}),
    }))
    if (record.viewerRole !== 'manager' && record.viewerRole !== 'both') {
      throw new RemoteError('desktopIm/cloud-admin-rejected', 'Only a designated project approver can decide or reconcile this project publication', {
        code: 'NOT_DESIGNATED_MANAGER',
        statusCode: 403,
      })
    }
    const devicePrivateKey = await this.owner.getOrgDevicePrivateKey?.()
    if (!devicePrivateKey) {
      throw new RemoteError(
        'desktopIm/cloud-not-enrolled',
        'Enrolled device signing key is unavailable in Desktop credentials; re-enroll this device before confirming project publications',
        {},
      )
    }
    const challenge = await this.callAdmin(() => client.issueProjectPublicationChallenge(deviceToken, {
      publicationId: record.publicationId,
      action: input.action,
      expectedTaskId: record.taskId,
      expectedRevisionId: record.revisionId,
      expectedDestinationChatId: record.destinationChatId,
      expectedBindingDigest: record.bindingDigest,
      expectedSummarySha256: record.summarySha256,
      ...(record.artifactId !== null ? { expectedArtifactId: record.artifactId } : {}),
      ...(record.artifactVersion !== null ? { expectedArtifactVersion: record.artifactVersion } : {}),
      ...(record.artifactSha256 !== null ? { expectedArtifactSha256: record.artifactSha256 } : {}),
      ...(input.reconcileOutcome !== undefined ? { reconcileOutcome: input.reconcileOutcome } : {}),
      ...(input.platformMessageId !== undefined ? { platformMessageId: input.platformMessageId } : {}),
    }))
    const signatureBase64 = signDeviceProof(devicePrivateKey, challenge.proofPayload)
    return {
      record,
      organizationName: this.state.organizationName ?? this.state.tenantId ?? record.tenantId,
      endpointUrl,
      caCertPem,
      serverCertSha256,
      actionProof: {
        deviceId: challenge.deviceId,
        challengeId: challenge.challengeId,
        signatureBase64,
        expiresAt: challenge.expiresAt,
      },
    }
  }

  private supportsManifestV3(): boolean {
    return this.state.lastCapabilities?.manifestVersions.includes(3) === true
  }

  private supportsManifestV4(): boolean {
    return this.state.lastCapabilities?.manifestVersions.includes(4) === true
  }

  private supportsManifestV5(): boolean {
    return this.state.lastCapabilities?.manifestVersions.includes(5) === true
  }

  private supportsManifestV6(): boolean {
    return this.state.lastCapabilities?.manifestVersions.includes(6) === true
  }

  private async fetchLivePhaseDReadinessLocked(): Promise<CloudPhaseDReadinessSnapshot | null> {
    if (this.state.endpointUrl === undefined || !this.supportsManifestV5()) return null
    const client = this.requireClient()
    if (this.state.orgMember !== undefined) {
      const deviceToken = await this.owner.getOrgDeviceToken?.()
      if (deviceToken !== undefined && deviceToken !== '') {
        return await this.callAdmin(() => client.getPhaseDReadinessWithDevice(deviceToken))
      }
    }
    return null
  }

  /**
   * Read the versioned Phase D connector readiness snapshot from the connected Linux service.
   *
   * @returns Phase D readiness snapshot, or null when the server does not advertise manifest v5.
   */
  async getPhaseDReadiness(): Promise<CloudPhaseDReadinessClient | null> {
    const raw = await this.fetchLivePhaseDReadinessLocked()
    return raw !== null ? cloudPhaseDReadinessClientSchema.parse(raw) : null
  }

  /**
   * List enrolled non-secret Phase D connector resources visible to this enrolled device.
   *
   * @param filter - Optional projectCode filter.
   * @returns Enrolled connector resources.
   */
  async listConnectorResources(
    filter: { readonly projectCode?: string | undefined } = {},
  ): Promise<readonly CloudConnectorResourceClient[]> {
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    const listed = await this.callAdmin(() => client.listConnectorResourcesWithDevice(deviceToken, filter))
    return listed.resources.map(res => cloudConnectorResourceClientSchema.parse(res))
  }

  /**
   * Preview one configured enrolled Feishu Base record with strict field projection under caller permissions.
   *
   * @param resourceId - Enrolled connector resource identifier.
   * @returns Strictly projected record fields and digest.
   */
  async previewConnectorResource(resourceId: string): Promise<CloudConnectorPreviewClient> {
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    const preview = await this.callAdmin(() => client.previewConnectorResourceWithDevice(deviceToken, resourceId))
    return cloudConnectorPreviewClientSchema.parse(preview)
  }

  /**
   * Prepare an inert single-field connector write intent for Desktop approval.
   *
   * @param rawInput - Target resource ID, proposed plain-text value, and optional metadata.
   * @returns Persisted `prepared` write record.
   */
  async prepareConnectorWrite(rawInput: CloudConnectorWritePrepareInput): Promise<CloudConnectorWriteClient> {
    const input = cloudConnectorWritePrepareInputSchema.parse(rawInput)
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    const res = await this.callAdmin(() => client.prepareConnectorWriteWithDevice(deviceToken, input))
    return cloudConnectorWriteClientSchema.parse(res.write)
  }

  /**
   * List durable Phase D connector write intents visible to this enrolled device.
   *
   * @param filter - Optional project, resource, task, or state filter.
   * @returns Matching durable write records.
   */
  async listConnectorWrites(filter: {
    readonly projectCode?: string | undefined
    readonly resourceId?: string | undefined
    readonly taskId?: string | undefined
    readonly state?: CloudConnectorWriteClient['state'] | undefined
  } = {}): Promise<readonly CloudConnectorWriteClient[]> {
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    const res = await this.callAdmin(() => client.listConnectorWritesWithDevice(deviceToken, filter))
    return res.writes.map(item => cloudConnectorWriteClientSchema.parse(item))
  }

  /**
   * Prepare pinned TLS metadata and a single-use action-bound Ed25519 proof for a designated
   * approver or operator to confirm a Phase D connector write decision or reconciliation natively.
   *
   * @param rawInput - Write UUID and exact intended action (`approve`, `reject`, or `reconcile`).
   * @returns Live write record, pinned TLS trust anchor, and single-use `actionProof`.
   */
  async prepareConnectorWriteBroker(
    rawInput: CloudConnectorWriteBrokerPrepareInput,
  ): Promise<CloudConnectorWriteBrokerContext> {
    const input = cloudConnectorWriteBrokerPrepareInputSchema.parse(rawInput)
    const { client, deviceToken, member } = await this.requireEnrolledDeviceLocked()
    const endpointUrl = this.state.endpointUrl
    const caCertPem = this.state.caCertPem
    const serverCertSha256 = this.state.serverCertSha256
    if (!endpointUrl || !caCertPem || !serverCertSha256) {
      throw new RemoteError('desktopIm/cloud-not-configured', 'Pinned Linux TLS trust anchor is required for native confirmation', {})
    }
    const detail = await this.callAdmin(() => client.getConnectorWriteWithDevice(deviceToken, input.writeId))
    const devicePrivateKey = await this.owner.getOrgDevicePrivateKey?.()
    if (!devicePrivateKey) {
      throw new RemoteError(
        'desktopIm/cloud-not-enrolled',
        'Enrolled device signing key is unavailable in Desktop credentials; re-enroll this device before confirming connector writes',
        {},
      )
    }
    const challenge = await this.callAdmin(() => client.issueConnectorWriteChallengeWithDevice(deviceToken, {
      writeId: detail.write.writeId,
      action: input.action,
      expectedBindingDigest: detail.write.bindingDigest,
    }))
    const signatureBase64 = signDeviceProof(devicePrivateKey, challenge.canonicalMessage)
    return cloudConnectorWriteBrokerContextSchema.parse({
      record: detail.write,
      organizationName: this.state.organizationName ?? this.state.tenantId ?? detail.write.tenantId,
      endpointUrl,
      caCertPem,
      serverCertSha256,
      actionProof: {
        deviceId: member.deviceId,
        challengeId: challenge.challengeId,
        signatureBase64,
        expiresAt: challenge.expiresAt,
      },
    })
  }

  /**
   * Execute an already-approved Phase D connector write after live pre-dispatch rechecks.
   *
   * @param input - Write UUID and optional expected binding digest.
   * @returns Updated durable write record and idempotent replay flag.
   */
  async executeConnectorWrite(input: {
    readonly writeId: string
    readonly expectedBindingDigest?: string | undefined
  }): Promise<{ readonly write: CloudConnectorWriteClient; readonly idempotentReplay: boolean }> {
    const { client, deviceToken } = await this.requireEnrolledDeviceLocked()
    const res = await this.callAdmin(() => client.executeConnectorWriteWithDevice(deviceToken, input))
    return {
      write: cloudConnectorWriteClientSchema.parse(res.write),
      idempotentReplay: res.idempotentReplay,
    }
  }

  private async fetchLivePhaseCReadinessLocked(): Promise<CloudPhaseCReadinessClient | null> {
    if (this.state.endpointUrl === undefined || !this.supportsManifestV4()) return null
    const client = this.requireClient()
    if (this.state.orgMember !== undefined) {
      const deviceToken = await this.owner.getOrgDeviceToken?.()
      if (deviceToken !== undefined && deviceToken !== '') {
        const readiness = await this.callAdmin(() => client.getOrgPhaseCReadiness(deviceToken))
        return cloudPhaseCReadinessClientSchema.parse(readiness)
      }
    }
    const adminToken = await this.owner.getAdminToken()
    if (adminToken !== undefined && adminToken !== '') {
      const readiness = await this.callAdmin(() => client.getAdminPhaseCReadiness(adminToken))
      return cloudPhaseCReadinessClientSchema.parse(readiness)
    }
    return null
  }

  private async fetchLiveCapabilityStatusLocked(): Promise<CloudCapabilityStatusClient | null> {
    if (this.state.endpointUrl === undefined) return null
    const client = this.requireClient()
    const options = this.supportsManifestV4() ? { includeWorkflowDetails: true } : undefined
    if (this.state.orgMember !== undefined) {
      const deviceToken = await this.owner.getOrgDeviceToken?.()
      if (deviceToken !== undefined && deviceToken !== '') {
        return this.callAdmin(() => client.getCapabilityStatus(deviceToken, options))
      }
    }
    const adminToken = await this.owner.getAdminToken()
    if (adminToken !== undefined && adminToken !== '') {
      return this.callAdmin(() => client.getAdminCapabilityStatus(adminToken, options))
    }
    return null
  }

  private buildTransientOrConfiguredClient(input: {
    readonly endpointUrl?: string | undefined
    readonly caCertPem?: string | undefined
    readonly serverCertSha256?: string | undefined
  }): RemoteResidentAdminClient {
    if (input.endpointUrl !== undefined) {
      return new RemoteResidentAdminClient({
        endpointUrl: input.endpointUrl,
        ...(input.caCertPem !== undefined ? { caCertPem: input.caCertPem } : {}),
        ...(input.serverCertSha256 !== undefined ? { serverCertSha256: input.serverCertSha256 } : {}),
        ...(this.state.timeoutMs !== undefined ? { timeoutMs: this.state.timeoutMs } : {}),
      })
    }
    return this.requireClient()
  }

  private async applyEndpointChangeLocked(input: ResidentAdminEndpointInput): Promise<void> {
    const parsed = residentAdminEndpointInputSchema.parse(input)
    const changed = this.state.endpointUrl !== parsed.endpointUrl
      || this.state.caCertPem !== parsed.caCertPem
      || this.state.serverCertSha256 !== parsed.serverCertSha256
    if (changed) {
      await this.owner.clearAdminToken()
      await this.clearOrgDeviceSecretsLocked()
    }
    this.state = {
      schemaVersion: 2,
      endpointUrl: parsed.endpointUrl,
      ...(parsed.caCertPem !== undefined ? { caCertPem: parsed.caCertPem } : {}),
      ...(parsed.serverCertSha256 !== undefined ? { serverCertSha256: parsed.serverCertSha256 } : {}),
      ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
      ...(!changed && this.state.tenantId !== undefined ? { tenantId: this.state.tenantId } : {}),
      ...(!changed && this.state.organizationName !== undefined ? { organizationName: this.state.organizationName } : {}),
      ...(!changed && this.state.negotiatedProtocolVersion !== undefined
        ? { negotiatedProtocolVersion: this.state.negotiatedProtocolVersion }
        : {}),
      ...(!changed && this.state.lastCapabilities !== undefined
        ? { lastCapabilities: this.state.lastCapabilities }
        : {}),
      ...(!changed && this.state.orgMember !== undefined ? { orgMember: this.state.orgMember } : {}),
      ...(!changed && this.state.pendingEnrollment !== undefined ? { pendingEnrollment: this.state.pendingEnrollment } : {}),
      ...(this.state.draft !== undefined ? { draft: this.state.draft } : {}),
      transferredApps: { ...this.state.transferredApps },
      continuations: [...this.state.continuations],
    }
    this.rebuildClient()
    await this.persist()
  }

  /**
   * Prepare pinned TLS metadata and a single-use, exact-action-bound Ed25519 proof for a
   * designated project manager mutating a project-owned schedule via native OS confirmation
   * (`admin_broker_confirm_project_schedule`). Keeps device tokens and private keys strictly inside
   * Desktop Host credentials and never touches SSH host-admin sessions.
   *
   * @param input - Project code, exact schedule action kind, and canonical request payload.
   * @returns Pinned TLS trust anchor, exact endpoint path/body, binding digest, and single-use `actionProof`.
   */
  async prepareProjectScheduleBroker(input: {
    readonly projectCode: string
    readonly action: CloudProjectScheduleActionKind
    readonly payload: Readonly<Record<string, unknown>>
  }): Promise<CloudProjectScheduleBrokerPrepared> {
    const projectCode = input.projectCode.trim()
    if (projectCode.length === 0) {
      throw new RemoteError('desktopIm/cloud-invalid-input', 'projectCode is required', {})
    }
    const { client, deviceToken, member } = await this.requireEnrolledDeviceLocked()
    const endpointUrl = this.state.endpointUrl
    const caCertPem = this.state.caCertPem
    const serverCertSha256 = this.state.serverCertSha256
    if (!endpointUrl || !caCertPem || !serverCertSha256) {
      throw new RemoteError(
        'desktopIm/cloud-not-configured',
        'Pinned Linux TLS trust anchor is required for native confirmation',
        {},
      )
    }
    const devicePrivateKey = await this.owner.getOrgDevicePrivateKey?.()
    if (!devicePrivateKey) {
      throw new RemoteError(
        'desktopIm/cloud-not-enrolled',
        'Enrolled device signing key is unavailable in Desktop credentials; re-enroll this device before confirming project schedule changes',
        {},
      )
    }
    const pathMap: Record<CloudProjectScheduleActionKind, CloudProjectScheduleBrokerPrepared['path']> = {
      create_project_schedule: '/v1/org/projects/schedules/create',
      update_project_schedule: '/v1/org/projects/schedules/update',
      stop_project_schedule: '/v1/org/projects/schedules/stop',
      trigger_project_schedule: '/v1/org/projects/schedules/trigger',
      reconcile_project_schedule: '/v1/org/projects/schedules/reconcile',
    }
    const serverAction: ProjectScheduleActionKind = input.action
    const targetPath = pathMap[input.action]
    const payloadWithoutProof: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(input.payload)) {
      if (k !== 'actionProof') payloadWithoutProof[k] = v
    }
    const canonicalBody: Record<string, unknown> = { ...payloadWithoutProof, projectCode }
    const targetId = input.action === 'create_project_schedule'
      ? (typeof canonicalBody.dispatchId === 'string' && canonicalBody.dispatchId.trim().length > 0
        ? canonicalBody.dispatchId.trim()
        : projectCode)
      : input.action === 'reconcile_project_schedule'
        ? (typeof canonicalBody.occurrenceKey === 'string' && canonicalBody.occurrenceKey.trim().length > 0
          ? canonicalBody.occurrenceKey.trim()
          : projectCode)
        : (typeof canonicalBody.scheduleRuleId === 'string' && canonicalBody.scheduleRuleId.trim().length > 0
          ? canonicalBody.scheduleRuleId.trim()
          : projectCode)

    const challenge = await this.callAdmin(() => client.requestProjectScheduleActionChallenge(deviceToken, {
      projectCode,
      action: serverAction,
      payload: canonicalBody,
    }))
    const signatureBase64 = signDeviceProof(devicePrivateKey, challenge.payloadToSign)
    return {
      organizationName: this.state.organizationName ?? this.state.tenantId ?? 'Organization',
      endpointUrl,
      caCertPem,
      serverCertSha256,
      path: targetPath,
      body: canonicalBody,
      bindingDigest: challenge.bindingDigest,
      targetId,
      actionProof: {
        deviceId: member.deviceId,
        challengeId: challenge.challengeId,
        signatureBase64,
        expiresAt: challenge.expiresAt,
      },
    }
  }

  /**
   * Return the enrolled member's pinned HTTPS client and device bearer credential for
   * Cloud Project Hub operations, or null when the desktop is offline or un-enrolled.
   * Never exposes SSH credentials or host administrator tokens.
   *
   * @returns Enrolled member device handle or null.
   */
  async getEnrolledProjectClient(): Promise<{
    readonly client: RemoteResidentAdminClient
    readonly deviceToken: string
    readonly memberId: string
    readonly organizationName: string
    readonly prepareProjectScheduleBroker: (input: {
      readonly projectCode: string
      readonly action: CloudProjectScheduleActionKind
      readonly payload: Readonly<Record<string, unknown>>
    }) => Promise<CloudProjectScheduleBrokerPrepared>
  } | null> {
    if (!this.client) return null
    const member = this.state.orgMember
    const deviceToken = await this.owner.getOrgDeviceToken?.()
    if (!member || !deviceToken?.trim()) return null
    return {
      client: this.client,
      deviceToken,
      memberId: member.memberId,
      organizationName: this.state.organizationName ?? 'Organization',
      prepareProjectScheduleBroker: input => this.prepareProjectScheduleBroker(input),
    }
  }

  private async requireEnrolledDeviceLocked(): Promise<{
    readonly client: RemoteResidentAdminClient
    readonly privateKeyPem: string | undefined
    readonly deviceToken: string
    readonly member: NonNullable<StoredResidentAdmin['orgMember']>
  }> {
    const client = this.requireClient()
    const member = this.state.orgMember
    const deviceToken = await this.owner.getOrgDeviceToken?.()
    const privateKeyPem = member?.nativeAdminDevice ? undefined : await this.owner.getOrgDevicePrivateKey?.()
    if (!member || !deviceToken?.trim() || (!member.nativeAdminDevice && !privateKeyPem?.trim())) {
      throw new RemoteError('desktopIm/cloud-not-enrolled', 'Connect this device to an organization first', {})
    }
    return { client, deviceToken, privateKeyPem, member }
  }

  private async setOrgDeviceSecretsLocked(deviceToken: string, privateKeyPem: string): Promise<void> {
    if (!this.owner.setOrgDeviceToken || !this.owner.setOrgDevicePrivateKey) {
      throw new RemoteError('desktopIm/bootstrap-failed', 'Device credential storage callbacks are not wired', {})
    }
    await this.owner.setOrgDeviceToken(deviceToken)
    await this.owner.setOrgDevicePrivateKey(privateKeyPem)
  }

  private async clearOrgDeviceSecretsLocked(): Promise<void> {
    await this.owner.clearOrgDeviceToken?.()
    await this.owner.clearOrgDevicePrivateKey?.()
    await this.owner.clearPendingEnrollmentPrivateKey?.()
  }

  private async setPendingEnrollmentKeyLocked(privateKeyPem: string): Promise<void> {
    if (!this.owner.setPendingEnrollmentPrivateKey) {
      throw new RemoteError('desktopIm/bootstrap-failed', 'Pending enrollment key storage callback is not wired', {})
    }
    await this.owner.setPendingEnrollmentPrivateKey(privateKeyPem)
  }

  private async getPendingEnrollmentKeyLocked(): Promise<string | undefined> {
    return this.owner.getPendingEnrollmentPrivateKey?.()
  }

  private async clearPendingEnrollmentKeyLocked(): Promise<void> {
    await this.owner.clearPendingEnrollmentPrivateKey?.()
  }

  private async snapshotOrgConnectionLocked(): Promise<CloudOrgConnectionSummary> {
    const deviceToken = await this.owner.getOrgDeviceToken?.()
    const member = this.state.orgMember
    const connected = Boolean(this.client && member && deviceToken && deviceToken.trim() !== '')
    const pending = this.state.pendingEnrollment
    const activeMember = connected ? member : undefined
    return {
      ...(activeMember?.nativeAdminDevice ? { nativeAdminDevice: true } : {}),
      configured: this.client !== undefined,
      connected,
      endpointUrl: this.state.endpointUrl ?? null,
      caCertPem: this.state.caCertPem ?? null,
      serverCertSha256: this.state.serverCertSha256 ?? null,
      tenantId: this.state.tenantId ?? null,
      organizationName: this.state.organizationName ?? null,
      memberId: activeMember?.memberId ?? null,
      displayName: activeMember?.displayName ?? null,
      role: activeMember?.role ?? null,
      deviceId: activeMember?.deviceId ?? null,
      deviceLabel: activeMember?.deviceLabel ?? null,
      publicKeyFingerprint: activeMember?.publicKeyFingerprint ?? null,
      authorizedProjects: activeMember ? [...activeMember.authorizedProjects] : [],
      negotiatedProtocolVersion: this.state.negotiatedProtocolVersion ?? null,
      capabilities: this.state.lastCapabilities ?? null,
      pendingEnrollment: pending && pending.kind === 'member'
        ? {
          enrollmentId: pending.enrollmentId,
          tenantId: pending.tenantId,
          organizationName: pending.organizationName,
          intendedMemberId: pending.intendedMemberId,
          intendedDisplayName: pending.intendedDisplayName,
          deviceId: pending.deviceId,
          verificationCode: pending.verificationCode,
          expiresAt: pending.expiresAt,
        }
        : null,
      draft: this.state.draft ?? null,
    }
  }

  private requireClient(): RemoteResidentAdminClient {
    if (!this.client) {
      throw new RemoteError('desktopIm/cloud-not-configured', 'Configure the Linux resident service endpoint first', {})
    }
    return this.client
  }

  private async requireEnrolledClient(): Promise<{ readonly client: RemoteResidentAdminClient; readonly token: string }> {
    const client = this.requireClient()
    const token = await this.owner.getAdminToken()
    if (!token || token.trim() === '' || this.state.tokenId === undefined) {
      throw new RemoteError('desktopIm/cloud-not-enrolled', 'Enroll an administrator credential with the Linux resident service first', {})
    }
    return { client, token }
  }

  private async callAdmin<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work()
    } catch (error) {
      if (error instanceof RemoteError) throw error
      if (error instanceof ResidentAdminClientError) {
        if (error.code === 'SHARED_EMPLOYEES_UNAVAILABLE') throw new RemoteError('desktopIm/cloud-shared-unavailable', error.message, {})
        throw new RemoteError('desktopIm/cloud-admin-rejected', `${error.code}: ${error.message}`, {
          code: error.code,
          statusCode: error.statusCode,
        })
      }
      throw new RemoteError(
        'desktopIm/cloud-admin-rejected',
        error instanceof Error ? error.message : 'Resident administration call failed',
        { code: 'TRANSPORT_ERROR', statusCode: 0 },
      )
    }
  }

  private rebuildClient(): void {
    if (!this.state.endpointUrl) {
      this.client = undefined
      return
    }
    this.client = new RemoteResidentAdminClient({
      endpointUrl: this.state.endpointUrl,
      ...(this.state.caCertPem !== undefined ? { caCertPem: this.state.caCertPem } : {}),
      ...(this.state.serverCertSha256 !== undefined ? { serverCertSha256: this.state.serverCertSha256 } : {}),
      ...(this.state.timeoutMs !== undefined ? { timeoutMs: this.state.timeoutMs } : {}),
    })
  }

  private async snapshotStatusLocked(): Promise<ResidentAdminStatus> {
    const token = await this.owner.getAdminToken()
    const localFeishu = await this.owner.getLocalFeishuSnapshot()
    return {
      configured: this.client !== undefined,
      enrolled: this.client !== undefined && this.state.tokenId !== undefined && Boolean(token && token.trim() !== ''),
      endpointUrl: this.state.endpointUrl ?? null,
      tenantId: this.state.tenantId ?? null,
      tokenId: this.state.tokenId ?? null,
      negotiatedProtocolVersion: this.state.negotiatedProtocolVersion ?? null,
      capabilities: this.state.lastCapabilities ?? null,
      localFeishuAppId: localFeishu.config?.appId ?? null,
      localFeishuEnabled: localFeishu.enabled || localFeishu.phase === 'connected' || localFeishu.phase === 'connecting',
      localFeishuPairingActive: localFeishu.pairing?.status === 'listening' || localFeishu.pairing?.status === 'matched',
      transferredApps: { ...this.state.transferredApps },
    }
  }

  private file(): string {
    return join(this.directory, 'resident-admin.json')
  }

  private async persist(): Promise<void> {
    await writeFileAtomic(this.file(), `${JSON.stringify(this.state)}\n`, { mode: 0o600, dirMode: 0o700 })
  }

  private mutate<T>(work: () => Promise<T> | T): Promise<T> {
    if (this.disposed) return Promise.reject(new RemoteError('desktopIm/closed', 'Desktop IM is closed', {}))
    const next = this.tail.then(
      () => (this.disposed ? Promise.reject(new RemoteError('desktopIm/closed', 'Desktop IM is closed', {})) : work()),
      () => (this.disposed ? Promise.reject(new RemoteError('desktopIm/closed', 'Desktop IM is closed', {})) : work()),
    )
    this.tail = next.then(() => undefined, () => undefined)
    return next
  }
}

function parseReviewedInput<T extends z.ZodType>(schema: T, rawInput: unknown): z.output<T> {
  const parsed = schema.safeParse(rawInput)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const path = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : ''
    throw new RemoteError(
      'desktopIm/cloud-invalid-input',
      `Invalid cloud publish input (${path}${issue?.message ?? parsed.error.message})`,
      {},
    )
  }
  return parsed.data
}

function indexReviewedFileEvidence(
  selectedRelativePaths: readonly string[],
  reviewedFiles: readonly CloudReviewedFileEvidence[],
): ReadonlyMap<string, CloudReviewedFileEvidence> {
  const selectedSet = new Set<string>()
  for (const relPath of selectedRelativePaths) {
    if (selectedSet.has(relPath)) {
      throw new RemoteError('desktopIm/cloud-invalid-input', `Duplicate selected file path '${relPath}'`, {})
    }
    selectedSet.add(relPath)
  }

  const reviewedByPath = new Map<string, CloudReviewedFileEvidence>()
  for (const entry of reviewedFiles) {
    if (!isSafeRelativeReleasePath(entry.relativePath)) {
      throw new RemoteError(
        'desktopIm/cloud-invalid-input',
        `Reviewed file path '${entry.relativePath}' is not a safe portable relative path`,
        {},
      )
    }
    if (reviewedByPath.has(entry.relativePath)) {
      throw new RemoteError(
        'desktopIm/cloud-invalid-input',
        `Duplicate reviewed file evidence for '${entry.relativePath}'`,
        {},
      )
    }
    reviewedByPath.set(entry.relativePath, entry)
  }

  for (const relPath of selectedSet) {
    if (!reviewedByPath.has(relPath)) {
      throw new RemoteError(
        'desktopIm/cloud-invalid-input',
        `Missing reviewed file evidence for selected file '${relPath}'`,
        {},
      )
    }
  }
  for (const relPath of reviewedByPath.keys()) {
    if (!selectedSet.has(relPath)) {
      throw new RemoteError(
        'desktopIm/cloud-invalid-input',
        `Unexpected extra reviewed file evidence for unselected file '${relPath}'`,
        {},
      )
    }
  }
  return reviewedByPath
}

async function readAndVerifyReviewedFilesOnDisk(
  workspaceCanonical: string,
  selectedRelativePaths: readonly string[],
  reviewedFiles: readonly CloudReviewedFileEvidence[],
): Promise<ReadonlyMap<string, Buffer>> {
  const reviewedByPath = indexReviewedFileEvidence(selectedRelativePaths, reviewedFiles)
  const verified = new Map<string, Buffer>()
  for (const [relPath, expected] of reviewedByPath.entries()) {
    const segments = relPath.split('/')
    let cursor = workspaceCanonical
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i]
      if (segment === undefined) continue
      cursor = join(cursor, segment)
      let info
      try {
        info = await lstat(cursor)
      } catch {
        throw new RemoteError(
          'desktopIm/cloud-reviewed-files-mismatch',
          `Reviewed file '${relPath}' is missing or unreadable in the workspace; rescan and review before submitting`,
          {},
        )
      }
      if (info.isSymbolicLink() || (i === segments.length - 1 && !info.isFile())) {
        throw new RemoteError(
          'desktopIm/cloud-reviewed-files-mismatch',
          `Reviewed file '${relPath}' is missing or unreadable in the workspace; rescan and review before submitting`,
          {},
        )
      }
    }
    let resolvedFile: string
    try {
      resolvedFile = await realpath(cursor)
    } catch {
      throw new RemoteError(
        'desktopIm/cloud-reviewed-files-mismatch',
        `Reviewed file '${relPath}' is missing or unreadable in the workspace; rescan and review before submitting`,
        {},
      )
    }
    const rel = relative(workspaceCanonical, resolvedFile)
    if (rel === '' || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) {
      throw new RemoteError(
        'desktopIm/cloud-reviewed-files-mismatch',
        `Reviewed file '${relPath}' is missing or unreadable in the workspace; rescan and review before submitting`,
        {},
      )
    }
    let rawBuffer: Buffer
    try {
      rawBuffer = await readFile(resolvedFile)
    } catch {
      throw new RemoteError(
        'desktopIm/cloud-reviewed-files-mismatch',
        `Reviewed file '${relPath}' is missing or unreadable in the workspace; rescan and review before submitting`,
        {},
      )
    }
    const immutableBuffer = Buffer.from(rawBuffer)
    const actualBytes = immutableBuffer.byteLength
    const actualSha256 = createHash('sha256').update(immutableBuffer).digest('hex')
    if (actualBytes !== expected.bytes || actualSha256 !== expected.sha256) {
      throw new RemoteError(
        'desktopIm/cloud-reviewed-files-mismatch',
        `Reviewed file '${relPath}' changed since preview (expected ${expected.bytes} bytes / ${expected.sha256.slice(0, 12)}, current ${actualBytes} bytes / ${actualSha256.slice(0, 12)}); rescan and review before submitting`,
        {},
      )
    }
    verified.set(relPath, immutableBuffer)
  }
  return verified
}

function verifyReviewedFilesAgainstDerivedPayload(
  selectedRelativePaths: readonly string[],
  reviewedFiles: readonly CloudReviewedFileEvidence[],
  derived: DerivedCloudRelease,
): ReadonlyMap<string, Buffer> {
  const reviewedByPath = new Map(indexReviewedFileEvidence(selectedRelativePaths, reviewedFiles))
  if (selectedRelativePaths.length === 0 && derived.generatedInstructions !== undefined) {
    const { relativePath, bytes, sha256 } = derived.generatedInstructions
    reviewedByPath.set(relativePath, { relativePath, bytes, sha256 })
  }

  for (const relPath of derived.files.keys()) {
    if (!reviewedByPath.has(relPath)) {
      throw new RemoteError(
        'desktopIm/cloud-reviewed-files-mismatch',
        `Derived upload payload contains unreviewed file '${relPath}'`,
        {},
      )
    }
  }

  const manifestByPath = new Map<string, CloudReleaseManifest['files'][number]>()
  for (const entry of derived.manifest.files) {
    if (!reviewedByPath.has(entry.relativePath)) {
      throw new RemoteError(
        'desktopIm/cloud-reviewed-files-mismatch',
        `Derived manifest contains unreviewed file '${entry.relativePath}'`,
        {},
      )
    }
    if (manifestByPath.has(entry.relativePath)) {
      throw new RemoteError(
        'desktopIm/cloud-reviewed-files-mismatch',
        `Derived manifest contains duplicate file entry '${entry.relativePath}'`,
        {},
      )
    }
    manifestByPath.set(entry.relativePath, entry)
  }

  const immutableFiles = new Map<string, Buffer>()
  for (const [relPath, expected] of reviewedByPath.entries()) {
    const rawBuffer = derived.files.get(relPath)
    if (rawBuffer === undefined) {
      throw new RemoteError(
        'desktopIm/cloud-reviewed-files-mismatch',
        `Reviewed file '${relPath}' is missing or unreadable in the derived upload payload; rescan and review before submitting`,
        {},
      )
    }
    const immutableBuffer = Buffer.from(rawBuffer)
    const actualBytes = immutableBuffer.byteLength
    const actualSha256 = createHash('sha256').update(immutableBuffer).digest('hex')
    if (actualBytes !== expected.bytes || actualSha256 !== expected.sha256) {
      throw new RemoteError(
        'desktopIm/cloud-reviewed-files-mismatch',
        `Reviewed file '${relPath}' changed since preview (expected ${expected.bytes} bytes / ${expected.sha256.slice(0, 12)}, derived ${actualBytes} bytes / ${actualSha256.slice(0, 12)}); rescan and review before submitting`,
        {},
      )
    }
    const manifestEntry = manifestByPath.get(relPath)
    if (manifestEntry === undefined || manifestEntry.bytes !== actualBytes || manifestEntry.sha256 !== actualSha256) {
      throw new RemoteError(
        'desktopIm/cloud-reviewed-files-mismatch',
        `Derived manifest digest for '${relPath}' does not match verified upload bytes`,
        {},
      )
    }
    immutableFiles.set(relPath, immutableBuffer)
  }

  return immutableFiles
}

function collectLocalOnlyDeps(capabilities: AuthoredEmployeeProfileLike['capabilities']): string[] {
  if (!capabilities) return []
  const deps: string[] = []
  for (const tool of capabilities.allowedTools ?? []) {
    if (classifyLocalOnlyCapability(tool) !== undefined) deps.push(`tool:${tool}`)
  }
  if (capabilities.allowTerminal === true) deps.push('allowTerminal')
  for (const declaredPath of capabilities.allowedPaths ?? []) {
    if (!isSafeRelativeReleasePath(declaredPath)) deps.push(`path:${declaredPath}`)
  }
  return deps
}
