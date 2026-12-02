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

import { randomUUID } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import {
  classifyLocalOnlyCapability,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  isSafeRelativeReleasePath,
  isSupportedStandingTeamId,
  linuxCapabilityInventorySchema,
  RemoteResidentAdminClient,
  ResidentAdminClientError,
  type AuthoredEmployeeProfileLike,
  type AuthoredStandingTeamLike,
  type AuthoredTeamSeatLike,
  type CloudReleaseManifest,
  type CloudReleaseValidationReport,
  type DerivedCloudRelease,
  type LinuxCapabilityInventory,
} from '@deepseek-ai/dsh-experimental-im-feishu/desktop'
import {
  cloudActivateInputSchema,
  cloudGroupBindingBeginInputSchema,
  cloudGroupBindingConfirmInputSchema,
  cloudPreflightInputSchema,
  cloudRollbackInputSchema,
  cloudStageInputSchema,
  residentAdminEndpointInputSchema,
  residentAdminEndpointUrlClientSchema,
  residentAdminEnrollInputSchema,
  residentAdminSha256ClientSchema,
  type CloudActivateInput,
  type CloudActivateResult,
  type CloudGroupBindingBeginInput,
  type CloudGroupBindingBeginResult,
  type CloudGroupBindingConfirmInput,
  type CloudGroupBindingConfirmResult,
  type CloudInspectResult,
  type CloudPreflightInput,
  type CloudPreflightResult,
  type CloudReleaseOwnershipResult,
  type CloudRollbackInput,
  type CloudStageInput,
  type CloudStageResult,
  type PublishCandidate,
  type ResidentAdminEndpointInput,
  type ResidentAdminEnrollInput,
  type ResidentAdminStatus,
} from './cloud-publish-schema.ts'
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
  getAssistants(this: void): DesktopAssistantRegistryLike | undefined
  listLocalProviders(this: void): readonly string[]
  getLocalFeishuSnapshot(this: void): Promise<ImSnapshot>
  disableLocalFeishu(this: void): Promise<ImSnapshot>
  cancelLocalFeishuPairing(this: void): Promise<ImSnapshot>
}

const storedTransferIntentSchema = z.object({
  recordedAt: z.iso.datetime(),
  localStoppedConfirmedAt: z.iso.datetime().nullable(),
}).strict()

const storedResidentAdminSchema = z.object({
  schemaVersion: z.literal(1),
  endpointUrl: residentAdminEndpointUrlClientSchema.optional(),
  caCertPem: z.string().min(1).optional(),
  serverCertSha256: residentAdminSha256ClientSchema.optional(),
  timeoutMs: z.number().int().positive().max(60_000).optional(),
  tenantId: z.string().min(1).optional(),
  tokenId: z.uuid().optional(),
  negotiatedProtocolVersion: z.number().int().positive().optional(),
  lastCapabilities: linuxCapabilityInventorySchema.optional(),
  transferredApps: z.record(z.string().min(1), storedTransferIntentSchema).default({}),
}).strict()

type StoredResidentAdmin = z.infer<typeof storedResidentAdminSchema>

/**
 * Serialized owner of Desktop cloud publishing state, TLS 1.3 Linux administration,
 * real authored entity preflight, and Feishu listener ownership transfer.
 */
export class CloudPublishStore {
  private state: StoredResidentAdmin = { schemaVersion: 1, transferredApps: {} }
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
      }
      this.state = {
        schemaVersion: 1,
        endpointUrl: input.endpointUrl,
        ...(input.caCertPem !== undefined ? { caCertPem: input.caCertPem } : {}),
        ...(input.serverCertSha256 !== undefined ? { serverCertSha256: input.serverCertSha256 } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(!changed && this.state.tenantId !== undefined ? { tenantId: this.state.tenantId } : {}),
        ...(!changed && this.state.tokenId !== undefined ? { tokenId: this.state.tokenId } : {}),
        ...(!changed && this.state.negotiatedProtocolVersion !== undefined
          ? { negotiatedProtocolVersion: this.state.negotiatedProtocolVersion }
          : {}),
        ...(!changed && this.state.lastCapabilities !== undefined
          ? { lastCapabilities: this.state.lastCapabilities }
          : {}),
        transferredApps: { ...this.state.transferredApps },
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
      const input = cloudPreflightInputSchema.parse(rawInput)
      const { derived, inventorySource } = await this.deriveFromLocalAuthoringLocked(input)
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
      const input = cloudPreflightInputSchema.parse(rawInput)
      const { client, token } = await this.requireEnrolledClient()
      const { derived } = await this.deriveFromLocalAuthoringLocked(input)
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
      const input = cloudStageInputSchema.parse(rawInput)
      const { client, token } = await this.requireEnrolledClient()
      const { derived } = await this.deriveFromLocalAuthoringLocked(input)
      const uploadRequestId = input.uploadRequestId ?? randomUUID()
      const staged = await this.callAdmin(() => client.stageRevision(token, {
        uploadRequestId,
        manifest: derived.manifest,
        files: derived.files,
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
   * Verify that starting or pairing a local Desktop Feishu listener for `appId` will not conflict
   * with an App ID transferred to the cloud resident service. Fails closed unless the cloud service
   * responds live and proves no active routes, challenges, pending transitions, DM admission, or
   * running Feishu WebSocket listener remain for this App ID.
   *
   * @param appId - Feishu App ID the local listener intends to start or pair with.
   * @returns Resolution when local ownership is permitted; throws `desktopIm/cloud-ownership-active` otherwise.
   */
  assertLocalListenerAllowed(appId: string): Promise<void> {
    return this.mutate(() => this.assertLocalListenerAllowedLocked(appId))
  }

  /**
   * Serialize local Feishu listener startup, probing, or pairing against concurrent cloud claim operations,
   * verifying any recorded cloud transfer hold for the resolved App ID before running `work`.
   *
   * @param resolveAppId - Callback resolving the target local Feishu App ID under the store lock.
   * @param work - Local Feishu controller operation to execute once ownership is permitted.
   * @returns Result of `work` once ownership verification succeeds.
   */
  runWithLocalFeishuListenerAllowed<T>(
    resolveAppId: () => Promise<string | undefined>,
    work: () => Promise<T>,
  ): Promise<T> {
    return this.mutate(async () => {
      const appId = await resolveAppId()
      if (appId !== undefined) {
        await this.assertLocalListenerAllowedLocked(appId)
      }
      return work()
    })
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
    if (!isAbsolute(input.workspaceDir)) {
      throw new RemoteError('desktopIm/cloud-invalid-input', 'Select an absolute local workspace folder', {})
    }
    const workspaceCanonical = await realpath(input.workspaceDir)
    const info = await stat(workspaceCanonical)
    if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) {
      throw new RemoteError('desktopIm/cloud-invalid-input', 'Select a local workspace folder owned by this desktop user', {})
    }

    const liveInventory = this.state.lastCapabilities
    const effectiveTenantId = input.tenantId ?? liveInventory?.tenantId ?? this.state.tenantId ?? 'local-preflight'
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

  private mutate<T>(work: () => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new RemoteError('desktopIm/closed', 'Desktop IM is closed', {}))
    const next = this.tail.then(
      () => (this.disposed ? Promise.reject(new RemoteError('desktopIm/closed', 'Desktop IM is closed', {})) : work()),
      () => (this.disposed ? Promise.reject(new RemoteError('desktopIm/closed', 'Desktop IM is closed', {})) : work()),
    )
    this.tail = next.then(() => undefined, () => undefined)
    return next
  }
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
