/**
 * Sanitized employee template export and cross-member organization handoff coordination (P2).
 *
 * Keeps local standing-team delegation (`GroupRoundScheduler` / `DispatchOwnershipManager` under the
 * desktop user's workspace permissions) strictly separate from cross-member organization handoffs
 * (`handoff:*` delivery keys linked to `desktopIm`'s `CloudProjectPublicationRecordClient`).
 *
 * @module @deepseek-ai/dsh-experimental-assistant-registry/org-handoff
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { SECRET_PATTERN } from './review-prediction.ts'
import type {
  AssistantProfile,
  AssistantProfileId,
  CreateEmployeeOrgHandoffRequest,
  EmployeeOrgHandoffRecord,
  ResolveEmployeeOrgHandoffShareResult,
  SanitizedEmployeeTemplate,
} from './types.ts'

const ABSOLUTE_LOCAL_PATH_PATTERN = /(?:^|[\s"'`(])(?:\/(?:Users|home|private|var|etc|tmp)\/|[A-Za-z]:\\)/u

interface StructuralDesktopImOrgService {
  getCloudOrgConnectionStatus?: () => Promise<{
    readonly connected: boolean
    readonly tenantId?: string | null | undefined
    readonly organizationId?: string | null | undefined
  } | undefined>
  getCloudCapabilityStatus?: () => Promise<{
    readonly disabledEmployeeIds?: readonly string[] | undefined
    readonly revokedEmployeeIds?: readonly string[] | undefined
  } | null>
  requestCloudProjectPublication?: (input: {
    readonly clientRequestId: string
    readonly taskId: string
    readonly destinationChatId: string
    readonly payloadKind: 'text_summary'
    readonly summaryText: string
  }) => Promise<{ readonly record: { readonly publicationId: string } }>
}

/** Authorization check payload evaluated both at handoff creation and before delivery. */
export interface OrgHandoffAuthorizationCheck {
  readonly phase: 'handoff' | 'delivery'
  readonly organizationId: string
  readonly requester: EmployeeOrgHandoffRecord['requester']
  readonly assignee: EmployeeOrgHandoffRecord['assignee']
}

/** Host dependencies supplied by AssistantService to the organization handoff coordinator. */
export interface OrganizationHandoffHost {
  readonly ctx: Context
  ensureCatalogReady(): Promise<void>
  getProfileSync(id: AssistantProfileId): AssistantProfile | undefined
  getOrgHandoffSync(handoffId: string): EmployeeOrgHandoffRecord | undefined
  listOrgHandoffsSync(profileId?: AssistantProfileId): readonly EmployeeOrgHandoffRecord[]
  putOrgHandoff(record: EmployeeOrgHandoffRecord): Promise<EmployeeOrgHandoffRecord>
  /** Optional authorization hook evaluated at handoff and delivery (also used in revocation tests). */
  isOrgHandoffAuthorized?: ((check: OrgHandoffAuthorizationCheck) => Promise<boolean> | boolean) | undefined
}

/**
 * Extract strictly shareable template fields from a local employee profile, stripping private memory,
 * credentials, local folder access (`capabilities.allowedPaths`), and session bindings.
 * @param profile - source employee profile.
 * @returns sanitized shareable employee template.
 */
export function sanitizeEmployeeTemplate(profile: AssistantProfile): SanitizedEmployeeTemplate {
  if (profile.deletedAt !== undefined) {
    throw new Error(`Cannot export template for deleted assistant profile '${profile.id}'`)
  }
  const name = profile.name.trim()
  const responsibility = profile.responsibility.trim()
  if (!name || !responsibility) {
    throw new Error('Employee template requires non-empty name and responsibility')
  }
  const instructions = profile.instructions?.trim() || undefined
  if (instructions !== undefined && SECRET_PATTERN.test(instructions)) {
    throw new Error('Employee template instructions contain secret-like credentials and cannot be exported')
  }
  if (instructions !== undefined && ABSOLUTE_LOCAL_PATH_PATTERN.test(instructions)) {
    throw new Error('Employee template instructions reference a local filesystem path and cannot be exported')
  }
  return {
    name,
    responsibility,
    ...(instructions !== undefined ? { instructions } : {}),
    ...(profile.avatar !== undefined ? { avatar: profile.avatar } : {}),
  }
}

function assertNoSecretOrLocalPath(field: string, value: string): void {
  if (SECRET_PATTERN.test(value)) {
    throw new Error(`Handoff ${field} contains secret-like credentials and is blocked`)
  }
  if (ABSOLUTE_LOCAL_PATH_PATTERN.test(value)) {
    throw new Error(`Handoff ${field} references a private local folder path and is blocked`)
  }
}

/**
 * Coordinates sanitized template exports and cross-member organization handoffs with
 * two-phase access checks, cross-organization isolation, explicit share choices, and
 * at-most-once delivery after retry.
 */
export class OrganizationHandoffCoordinator {
  constructor(private readonly host: OrganizationHandoffHost) {}

  private getDesktopIm(): StructuralDesktopImOrgService | undefined {
    return this.host.ctx.get('desktopIm') as StructuralDesktopImOrgService | undefined
  }

  private async verifyOrganizationAndAccess(
    phase: 'handoff' | 'delivery',
    organizationId: string,
    requester: EmployeeOrgHandoffRecord['requester'],
    assignee: EmployeeOrgHandoffRecord['assignee'],
  ): Promise<void> {
    const assigneeProfile = this.host.getProfileSync(assignee.employeeId)
    if (!assigneeProfile || assigneeProfile.deletedAt !== undefined || assigneeProfile.archivedAt !== undefined) {
      throw new Error(`Assignee employee '${assignee.employeeId}' is unavailable at ${phase}`)
    }
    if (requester.employeeId !== undefined) {
      const requesterProfile = this.host.getProfileSync(requester.employeeId)
      if (!requesterProfile || requesterProfile.deletedAt !== undefined || requesterProfile.archivedAt !== undefined) {
        throw new Error(`Requester employee '${requester.employeeId}' is unavailable at ${phase}`)
      }
    }

    const desktopIm = this.getDesktopIm()
    if (desktopIm?.getCloudOrgConnectionStatus) {
      const org = await desktopIm.getCloudOrgConnectionStatus()
      if (org?.connected) {
        const activeOrgId = org.tenantId ?? org.organizationId
        if (activeOrgId && activeOrgId !== organizationId) {
          throw new Error(`cross_organization_denied: organization '${organizationId}' does not match enrolled '${activeOrgId}'`)
        }
      }
    }

    if (desktopIm?.getCloudCapabilityStatus) {
      const cap = await desktopIm.getCloudCapabilityStatus()
      const blocked = new Set([...(cap?.disabledEmployeeIds ?? []), ...(cap?.revokedEmployeeIds ?? [])])
      if (blocked.has(assignee.employeeId)) {
        throw new Error(`access_revoked: assignee employee '${assignee.employeeId}' is revoked at ${phase}`)
      }
      if (requester.employeeId !== undefined && blocked.has(requester.employeeId)) {
        throw new Error(`access_revoked: requester employee '${requester.employeeId}' is revoked at ${phase}`)
      }
    }

    if (this.host.isOrgHandoffAuthorized) {
      const allowed = await this.host.isOrgHandoffAuthorized({ phase, organizationId, requester, assignee })
      if (!allowed) {
        throw new Error(`access_revoked: organization handoff denied at ${phase}`)
      }
    }
  }

  /**
   * Export one employee profile as a sanitized shareable template without private memory,
   * credentials, or local workspace folder paths.
   * @param profileId - source employee profile identifier.
   * @returns sanitized shareable template.
   */
  async exportEmployeeTemplate(profileId: AssistantProfileId): Promise<SanitizedEmployeeTemplate> {
    await this.host.ensureCatalogReady()
    const profile = this.host.getProfileSync(profileId)
    if (!profile) {
      throw new Error(`Assistant profile '${profileId}' not found`)
    }
    return sanitizeEmployeeTemplate(profile)
  }

  /**
   * List durable organization handoffs involving the specified employee profile.
   * @param profileId - optional requester or assignee profile filter.
   * @returns matching handoff records sorted newest-updated first.
   */
  listEmployeeOrgHandoffs(profileId?: AssistantProfileId): readonly EmployeeOrgHandoffRecord[] {
    return this.host.listOrgHandoffsSync(profileId)
  }

  /**
   * Create one cross-member organization handoff, verifying access at handoff time and keeping
   * local standing-team delegation strictly separated.
   * @param request - handoff metadata, permitted inputs, and destination.
   * @returns persisted handoff record in `'handed_off'` state.
   */
  async createEmployeeOrgHandoff(request: CreateEmployeeOrgHandoffRequest): Promise<EmployeeOrgHandoffRecord> {
    await this.host.ensureCatalogReady()
    const organizationId = request.organizationId.trim()
    const requesterMemberId = request.requester.memberId.trim()
    const assigneeMemberId = request.assignee.memberId.trim()
    const task = request.task.trim()
    const destinationId = request.resultDestination.destinationId.trim()

    if (!organizationId || !requesterMemberId || !assigneeMemberId || !task || !destinationId) {
      throw new Error('Organization handoff requires organizationId, requester, assignee, task, and destination')
    }

    // Keep local standing-team delegation strictly in GroupRoundScheduler / DispatchOwnershipManager.
    if (
      destinationId.startsWith('team:') ||
      destinationId.startsWith('round:') ||
      (requesterMemberId === assigneeMemberId && request.resultDestination.kind === 'requester_inbox')
    ) {
      throw new Error(
        'local_standing_team_delegation_separate: use local standing teams for same-member desktop workspace delegation',
      )
    }

    assertNoSecretOrLocalPath('task', task)
    const permittedInputs = (request.permittedInputs ?? []).map((item) => {
      const label = item.label.trim()
      if (!label) throw new Error('Permitted input label cannot be empty')
      assertNoSecretOrLocalPath('permitted input label', label)
      if (item.excerpt !== undefined) {
        assertNoSecretOrLocalPath('permitted input excerpt', item.excerpt)
      }
      return {
        label,
        ...(item.sha256 !== undefined ? { sha256: item.sha256 } : {}),
        ...(item.excerpt !== undefined ? { excerpt: item.excerpt } : {}),
      }
    })

    const requester = {
      memberId: requesterMemberId,
      ...(request.requester.employeeId !== undefined ? { employeeId: request.requester.employeeId } : {}),
    }
    const assignee = {
      memberId: assigneeMemberId,
      employeeId: request.assignee.employeeId,
    }

    await this.verifyOrganizationAndAccess('handoff', organizationId, requester, assignee)

    const handoffId = request.handoffId?.trim() || `hnd-${randomUUID()}`
    const existing = this.host.getOrgHandoffSync(handoffId)
    if (existing !== undefined) {
      if (existing.organizationId !== organizationId) {
        throw new Error('cross_organization_denied: handoff identifier belongs to another organization')
      }
      return existing
    }

    const now = Date.now()
    const record: EmployeeOrgHandoffRecord = {
      handoffId,
      organizationId,
      requester,
      assignee,
      task,
      permittedInputs,
      resultDestination: {
        kind: request.resultDestination.kind,
        destinationId,
        ...(request.resultDestination.projectCode !== undefined
          ? { projectCode: request.resultDestination.projectCode.trim() }
          : {}),
      },
      deliveryKey: `handoff:${handoffId}`,
      state: 'handed_off',
      shareChoice: 'pending_choice',
      createdAt: now,
      updatedAt: now,
    }
    return await this.host.putOrgHandoff(record)
  }

  /**
   * Record a completed handoff's result candidate without auto-sharing; an explicit choice
   * via {@link resolveEmployeeOrgHandoffShare} is always required before delivery.
   * @param handoffId - handoff identifier.
   * @param resultSummary - sanitized result summary awaiting explicit share choice.
   * @param callerOrganizationId - organization ID of the caller for isolation enforcement.
   * @returns updated handoff record awaiting share choice.
   */
  async recordEmployeeOrgHandoffResult(
    handoffId: string,
    resultSummary: string,
    callerOrganizationId: string,
  ): Promise<EmployeeOrgHandoffRecord> {
    await this.host.ensureCatalogReady()
    const existing = this.host.getOrgHandoffSync(handoffId)
    if (!existing) throw new Error(`Organization handoff '${handoffId}' not found`)
    if (existing.organizationId !== callerOrganizationId.trim()) {
      throw new Error('cross_organization_denied: caller organization does not own this handoff')
    }
    if (existing.state !== 'handed_off') {
      throw new Error(`Organization handoff '${handoffId}' cannot record result from state '${existing.state}'`)
    }
    const trimmedSummary = resultSummary.trim()
    if (!trimmedSummary) throw new Error('Handoff result summary cannot be empty')
    assertNoSecretOrLocalPath('result summary', trimmedSummary)

    const updated: EmployeeOrgHandoffRecord = {
      ...existing,
      state: 'completed_pending_share_choice',
      shareChoice: 'pending_choice',
      resultSummary: trimmedSummary,
      updatedAt: Date.now(),
    }
    return await this.host.putOrgHandoff(updated)
  }

  /**
   * Resolve the explicit result-sharing choice (`share` or `withhold`), rechecking access at
   * delivery time and guaranteeing at-most-once delivery on retries.
   * @param handoffId - handoff identifier.
   * @param choice - explicit choice to share or withhold the completed result.
   * @param callerOrganizationId - organization ID of the caller for isolation enforcement.
   * @returns updated handoff record and duplicate-suppression flag.
   */
  async resolveEmployeeOrgHandoffShare(
    handoffId: string,
    choice: 'share' | 'withhold',
    callerOrganizationId: string,
  ): Promise<ResolveEmployeeOrgHandoffShareResult> {
    await this.host.ensureCatalogReady()
    const existing = this.host.getOrgHandoffSync(handoffId)
    if (!existing) throw new Error(`Organization handoff '${handoffId}' not found`)
    if (existing.organizationId !== callerOrganizationId.trim()) {
      throw new Error('cross_organization_denied: caller organization does not own this handoff')
    }

    // At-most-once delivery guarantee on retry after successful delivery.
    if (choice === 'share' && existing.state === 'delivered') {
      return { record: existing, duplicateSuppressed: true }
    }

    if (existing.state !== 'completed_pending_share_choice') {
      throw new Error(`Organization handoff '${handoffId}' cannot resolve share choice from state '${existing.state}'`)
    }

    if (choice === 'withhold') {
      const withheld: EmployeeOrgHandoffRecord = {
        ...existing,
        state: 'withheld',
        shareChoice: 'withheld',
        updatedAt: Date.now(),
      }
      return { record: await this.host.putOrgHandoff(withheld), duplicateSuppressed: false }
    }

    if (!existing.resultSummary) {
      throw new Error(`Organization handoff '${handoffId}' has no result summary to share`)
    }

    // Recheck access & revocation at delivery time before releasing the result.
    try {
      await this.verifyOrganizationAndAccess('delivery', existing.organizationId, existing.requester, existing.assignee)
    } catch (error) {
      const denialReason = error instanceof Error ? error.message : String(error)
      const revoked: EmployeeOrgHandoffRecord = {
        ...existing,
        state: 'revoked',
        denialReason,
        updatedAt: Date.now(),
      }
      await this.host.putOrgHandoff(revoked)
      throw error
    }

    let linkedPublicationId = existing.linkedPublicationId
    let deliveredReceiptId = `receipt:${existing.handoffId}`
    const desktopIm = this.getDesktopIm()
    if (
      existing.resultDestination.kind === 'project_publication' &&
      desktopIm?.requestCloudProjectPublication
    ) {
      const pub = await desktopIm.requestCloudProjectPublication({
        clientRequestId: existing.deliveryKey,
        taskId: existing.deliveryKey,
        destinationChatId: existing.resultDestination.destinationId,
        payloadKind: 'text_summary',
        summaryText: existing.resultSummary,
      })
      linkedPublicationId = pub.record.publicationId
      deliveredReceiptId = pub.record.publicationId
    }

    const delivered: EmployeeOrgHandoffRecord = {
      ...existing,
      state: 'delivered',
      shareChoice: 'explicitly_shared',
      ...(linkedPublicationId !== undefined ? { linkedPublicationId } : {}),
      deliveredReceiptId,
      updatedAt: Date.now(),
    }
    return { record: await this.host.putOrgHandoff(delivered), duplicateSuppressed: false }
  }
}
