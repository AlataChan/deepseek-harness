/**
 * Single shared server-side authorization resolver for Octopus Cloud Project Workspaces
 * and published cloud employees.
 *
 * Intersects pinned `audienceScope`, live project membership and removal fences,
 * explicit narrow allowlists (failing closed when empty, matching only exact verified
 * identity tuples without display-label fallbacks), verified identity bindings, active
 * unrevoked device and participant grants, server-derived private-task ownership,
 * seat capability grants, live monotonic capability/membership revocation sequences,
 * route bindings, and designated project manager separation across every runtime
 * enforcement point (admission, model tool listing, tool execution, pre-transmission
 * dispatch, retry, chunked download, result delivery, subsequent context reuse, and
 * cached-view refresh).
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/cloud-auth-resolver
 */

import { z } from 'zod'
import {
  resolveEffectiveSeatCapabilities,
  type CapabilityAudience,
  type CapabilityDisableState,
  type CloudPhaseDReadinessSnapshot,
  type CloudProjectWorkspaceReadinessSnapshot,
  type CloudReleaseManifest,
  type CloudReleaseSeat,
  type CloudWebReadinessSnapshot,
  type ConnectorCapabilityDisableState,
  type EffectiveSeatCapabilityResolution,
  type OptionalWebCapability,
  type ProjectCapabilityDisableState,
  availableOptionalWebToolsFromReadiness,
} from './cloud-release.ts'
import type { OrgDeviceRecord, OrgMemberRecord, PublicationAudienceScope } from './cloud-org-schema.ts'
import { personKey, type VerifiedPerson } from './person-identity.ts'

/** Enforcement surface invoking the shared authorization resolver. */
export const cloudAuthorizationPointSchema = z.enum([
  'admission',
  'tool_list',
  'tool_execute',
  'pre_transmit',
  'retry',
  'download',
  'result_delivery',
  'context_reuse',
  'cached_view',
  'project_read',
  'project_mutate',
  'asset_pull',
  'asset_push',
  'handoff_submit',
  'manager_approve',
])

/** Enforcement point checked through {@link CloudAuthorizationResolver}. */
export type CloudAuthorizationPoint = z.infer<typeof cloudAuthorizationPointSchema>

/** Closed denial reason codes returned by {@link CloudAuthorizationResolver}. */
export const cloudAuthorizationDenialCodeSchema = z.enum([
  'REVISION_NOT_FOUND',
  'REVISION_REVOKED',
  'TARGET_WITHDRAWN',
  'TENANT_MISMATCH',
  'PROJECT_NOT_AUTHORIZED',
  'MEMBER_NOT_FOUND',
  'MEMBER_REMOVED',
  'DEVICE_NOT_FOUND',
  'DEVICE_REVOKED',
  'IDENTITY_FAMILY_MISMATCH',
  'IDENTITY_BINDING_MISSING',
  'PARTICIPANT_GRANT_REQUIRED',
  'PARTICIPANT_GRANT_REVOKED',
  'NARROW_ALLOWLIST_EMPTY',
  'AUDIENCE_DENIED',
  'FORGED_OWNERSHIP_REJECTED',
  'NOT_PRIVATE_TASK_OWNER',
  'TASK_NOT_FOUND',
  'CAPABILITY_DISABLED',
  'ROUTE_DISABLED',
  'AUTHORIZATION_SEQ_STALE',
  'NOT_DESIGNATED_MANAGER',
  'HOST_ADMIN_NOT_MANAGER',
  'RESOURCE_VISIBILITY_DENIED',
])

/** Closed denial code returned by {@link CloudAuthorizationResolver}. */
export type CloudAuthorizationDenialCode = z.infer<typeof cloudAuthorizationDenialCodeSchema>

/** Authenticated caller principal presented to the shared authorization resolver. */
export type CloudAuthorizationCaller =
  | {
    readonly kind: 'device'
    readonly tenantId: string
    readonly memberId: string
    readonly deviceId: string
    /** Optional explicit verified Feishu/DingTalk person bound to this caller. */
    readonly verifiedPerson?: VerifiedPerson | null | undefined
    /** Whether the caller also holds host-admin status (grants zero bypasses for narrow audience or project manager roles). */
    readonly isHostAdmin?: boolean | undefined
  }
  | {
    readonly kind: 'channel_person'
    readonly tenantId: string
    readonly person: VerifiedPerson
    /** Optional linked org member ID resolved server-side from durable bindings (never caller-supplied). */
    readonly linkedMemberId?: string | null | undefined
  }

/** Server-owned durable private-task ownership evidence (never constructed from untrusted request fields). */
export interface DurablePrivateTaskOwnership {
  readonly taskId: string
  readonly deliveryKey?: string | undefined
  readonly tenantId: string
  readonly projectCode: string
  readonly revisionId?: string | undefined
  readonly ownerMemberId: string | null
  readonly ownerPersonKey: string | null
  readonly pinnedAuthorizationSeq?: number | undefined
  readonly pinnedMembershipAuthSeq?: number | undefined
  readonly capabilityRevoked?: boolean | undefined
}

/** Minimal durable revision projection required by the shared authorization resolver. */
export interface AuthorizableRevisionView {
  readonly revisionId: string
  readonly tenantId: string
  readonly projectCode: string
  readonly manifest: CloudReleaseManifest | null
  readonly status: string
  readonly revokedAt?: string | null | undefined
  readonly lastError?: string | null | undefined
  readonly approvedAtSeq?: number | null | undefined
  readonly audienceScope?: PublicationAudienceScope | undefined
}

/** Minimal durable participant grant projection required by the shared authorization resolver. */
export interface AuthorizableParticipantGrantView {
  readonly tenantId: string
  readonly projectCode: string
  readonly memberId: string | null
  readonly person: VerifiedPerson
  readonly status: 'active' | 'revoked'
}

/** Minimal durable designated project manager entry (strictly separate from host administrators). */
export interface AuthorizableProjectManagerView {
  readonly tenantId: string
  readonly projectCode: string
  readonly memberId: string
  readonly status: 'active' | 'revoked'
}

/** Read-only durable state snapshot queried synchronously by {@link CloudAuthorizationResolver}. */
export interface CloudAuthorizationStateReader {
  readonly tenantId: string
  getOrgMember(memberId: string): OrgMemberRecord | undefined
  listOrgMembers(): readonly OrgMemberRecord[]
  getOrgDevice(deviceId: string): OrgDeviceRecord | undefined
  listMemberDevices(memberId: string): readonly OrgDeviceRecord[]
  getRevision(revisionId: string): AuthorizableRevisionView | undefined
  getEffectiveAudienceScope(revisionId: string, deliveryKey?: string): PublicationAudienceScope
  listParticipantGrants(projectCode: string): readonly AuthorizableParticipantGrantView[]
  getCapabilityAuthorizationSeq(): number
  getMembershipAuthorizationSeq(): number
  getMemberRemovedAtSeq(memberId: string): number | undefined
  listDisabledWebCapabilities(employeeId: string): readonly CapabilityDisableState[]
  listDisabledConnectorCapabilities(employeeId: string): readonly ConnectorCapabilityDisableState[]
  listDisabledProjectCapabilities(employeeId: string, projectCode: string): readonly ProjectCapabilityDisableState[]
  isTargetWithdrawn(projectCode: string, targetId: string, revisionId?: string): boolean
  isRouteEnabled?(routeId: string): boolean
  listProjectManagers(projectCode: string): readonly AuthorizableProjectManagerView[]
  hasStaticTaskGrant?(projectCode: string, person: VerifiedPerson): boolean
  isStaticPersonRevoked?(personKeyValue: string): boolean
  getRevisionApprovedAtConnectorSeq?(revisionId: string): number | null
}

/** Input to {@link CloudAuthorizationResolver.authorizeAccess}. */
export interface CloudAuthorizationRequest {
  readonly point: CloudAuthorizationPoint
  readonly caller: CloudAuthorizationCaller
  readonly projectCode: string
  readonly revisionId?: string | undefined
  readonly deliveryKey?: string | undefined
  readonly audience?: CapabilityAudience | undefined
  readonly routeId?: string | null | undefined
  /**
   * Caller-supplied `requesterMemberId` assertion from an untrusted request.
   * Passing any defined value is unconditionally rejected with `FORGED_OWNERSHIP_REJECTED`.
   */
  readonly callerSuppliedRequesterMemberId?: string | undefined
  /**
   * Durable server-owned task record looked up by the server when private-task access is checked.
   * When `requirePrivateOwner` is true and this is absent, access fails closed with `TASK_NOT_FOUND`.
   */
  readonly serverOwnedTask?: DurablePrivateTaskOwnership | null | undefined
  /** When true, caller must match `serverOwnedTask` ownership (no narrow-allowlist or org-wide bypass). */
  readonly requirePrivateOwner?: boolean | undefined
  /** When true, require explicit live project membership even on `organization_wide` revisions (e.g. project mutations/assets). */
  readonly requireProjectMembership?: boolean | undefined
  /** Optional seat & capability checks evaluated using the same shared resolver. */
  readonly seatCheck?: {
    readonly seat: CloudReleaseSeat
    readonly role: 'private' | 'team-lead' | 'team-seat'
    readonly requiredTools?: readonly string[] | undefined
    readonly webReadiness?: CloudWebReadinessSnapshot | undefined
    readonly connectorReadiness?: CloudPhaseDReadinessSnapshot | undefined
    readonly projectReadiness?: CloudProjectWorkspaceReadinessSnapshot | undefined
    readonly availableOptionalWebTools?: ReadonlySet<OptionalWebCapability> | undefined
  } | undefined
}

/** Structured allow/deny decision produced by {@link CloudAuthorizationResolver}. */
export type CloudAuthorizationDecision =
  | {
    readonly allowed: true
    readonly tenantId: string
    readonly projectCode: string
    readonly revisionId: string | null
    readonly audienceScope: PublicationAudienceScope
    readonly accessMode: 'private_owner' | 'narrow_allowlist' | 'project_member' | 'organization_wide' | 'designated_manager'
    readonly authorizationSeq: number
    readonly membershipAuthSeq: number
    readonly effectiveSeat?: EffectiveSeatCapabilityResolution | undefined
  }
  | {
    readonly allowed: false
    readonly code: CloudAuthorizationDenialCode
    readonly reason: string
    readonly tenantId: string
    readonly projectCode: string
    readonly revisionId: string | null
    readonly audienceScope: PublicationAudienceScope
    readonly authorizationSeq: number
    readonly membershipAuthSeq: number
  }

/**
 * Compare two verified platform identities strictly across provider, appId, tenantId, family, and value.
 * Display labels and bare member IDs are never matched.
 *
 * @param left - First verified person identity.
 * @param right - Second verified person identity.
 * @returns True only when every identity coordinate and identifier family match identically.
 */
export function matchesVerifiedIdentity(left: VerifiedPerson, right: VerifiedPerson): boolean {
  return left.appId === right.appId
    && left.tenantId === right.tenantId
    && left.family === right.family
    && left.value === right.value
}

function hasSameValueDifferentFamily(candidate: VerifiedPerson, target: VerifiedPerson): boolean {
  return candidate.appId === target.appId
    && candidate.tenantId === target.tenantId
    && candidate.value === target.value
    && candidate.family !== target.family
}

function isRevisionRevoked(revision: AuthorizableRevisionView): boolean {
  if (revision.revokedAt !== undefined && revision.revokedAt !== null) return true
  if (revision.status === 'failed' && revision.lastError?.startsWith('Revoked before binary rollback') === true) {
    return true
  }
  return false
}

/**
 * Single durable server-side authorization resolver enforcing membership, device,
 * identity-family, participant-grant, narrow-allowlist, private-ownership, sequence,
 * route, capability, and designated-manager invariants uniformly across all runtime surfaces.
 */
export class CloudAuthorizationResolver {
  /**
   * @param reader - Durable read-only state reader backed by the tenant's sole-writer deployment store.
   */
  constructor(private readonly reader: CloudAuthorizationStateReader) {}

  /**
   * Evaluate live authorization for one caller, project, optional revision, optional private task,
   * optional route, and optional seat/tool capabilities.
   *
   * @param request - Authorization request describing the enforcement point, authenticated caller, and target resource.
   * @returns Structured allow or fail-closed deny decision.
   */
  authorizeAccess(request: CloudAuthorizationRequest): CloudAuthorizationDecision {
    const authorizationSeq = this.reader.getCapabilityAuthorizationSeq()
    const membershipAuthSeq = this.reader.getMembershipAuthorizationSeq()
    const tenantId = this.reader.tenantId
    const projectCode = request.projectCode
    const revision = request.revisionId !== undefined ? this.reader.getRevision(request.revisionId) : undefined
    const audienceScope: PublicationAudienceScope = revision !== undefined
      ? this.reader.getEffectiveAudienceScope(revision.revisionId, request.deliveryKey)
      : 'project_members'

    const deny = (
      code: CloudAuthorizationDenialCode,
      reason: string,
    ): CloudAuthorizationDecision => ({
      allowed: false,
      code,
      reason,
      tenantId,
      projectCode,
      revisionId: request.revisionId ?? null,
      audienceScope,
      authorizationSeq,
      membershipAuthSeq,
    })

    // 1. Unconditionally reject caller-supplied requesterMemberId assertions.
    if (request.callerSuppliedRequesterMemberId !== undefined) {
      return deny(
        'FORGED_OWNERSHIP_REJECTED',
        'Caller-supplied requesterMemberId assertions are prohibited; private-task ownership is derived exclusively from durable server-owned task records',
      )
    }

    // 2. Enforce tenant match on caller.
    if (request.caller.tenantId !== tenantId) {
      return deny('TENANT_MISMATCH', `Caller tenant '${request.caller.tenantId}' does not match tenant '${tenantId}'`)
    }

    // 3. Validate live revision and target liveness when a revision is referenced.
    if (request.revisionId !== undefined) {
      if (!revision) {
        return deny('REVISION_NOT_FOUND', `Revision '${request.revisionId}' does not exist`)
      }
      if (revision.tenantId !== tenantId) {
        return deny('TENANT_MISMATCH', `Revision '${revision.revisionId}' belongs to another tenant`)
      }
      if (revision.projectCode !== projectCode) {
        return deny('PROJECT_NOT_AUTHORIZED', `Revision '${revision.revisionId}' belongs to project '${revision.projectCode}', not '${projectCode}'`)
      }
      if (isRevisionRevoked(revision)) {
        return deny('REVISION_REVOKED', `Revision '${revision.revisionId}' has been revoked`)
      }
      const targetId = revision.manifest?.target.id
      if (targetId !== undefined && this.reader.isTargetWithdrawn(projectCode, targetId, revision.revisionId)) {
        return deny('TARGET_WITHDRAWN', `Published target '${targetId}' on project '${projectCode}' has been withdrawn`)
      }
    }

    // 4. Validate bound route liveness if specified.
    if (request.routeId !== undefined && request.routeId !== null && this.reader.isRouteEnabled !== undefined) {
      if (!this.reader.isRouteEnabled(request.routeId)) {
        return deny('ROUTE_DISABLED', `Route '${request.routeId}' is disabled or revoked`)
      }
    }

    // 5. Authenticate live member, device, identity binding, and participant grant status.
    const grants = this.reader.listParticipantGrants(projectCode)
    let activeMember: OrgMemberRecord | undefined
    let callerPersons: VerifiedPerson[] = []
    let hasActiveParticipantGrant = false
    let hasLiveProjectMembership = false

    if (request.caller.kind === 'device') {
      const device = this.reader.getOrgDevice(request.caller.deviceId)
      if (!device || device.tenantId !== tenantId || device.memberId !== request.caller.memberId) {
        return deny('DEVICE_NOT_FOUND', `Enrolled device '${request.caller.deviceId}' was not found for member '${request.caller.memberId}'`)
      }
      if (device.status !== 'active' || device.revokedAt !== null) {
        return deny('DEVICE_REVOKED', `Enrolled device '${device.deviceId}' has been revoked`)
      }
      const member = this.reader.getOrgMember(request.caller.memberId)
      if (!member || member.tenantId !== tenantId) {
        return deny('MEMBER_NOT_FOUND', `Organization member '${request.caller.memberId}' was not found`)
      }
      if (member.status !== 'active') {
        return deny('MEMBER_REMOVED', `Organization member '${member.memberId}' has been removed`)
      }
      activeMember = member
      hasLiveProjectMembership = member.authorizedProjects.includes(projectCode)

      if (member.feishuPerson) callerPersons.push(member.feishuPerson)
      const callerVerifiedPerson = request.caller.verifiedPerson
      if (callerVerifiedPerson) {
        if (!callerPersons.some(p => matchesVerifiedIdentity(p, callerVerifiedPerson))) {
          callerPersons.push(callerVerifiedPerson)
        }
      }

      // Check participant grants linked to this member or their verified person(s) on this project.
      for (const grant of grants) {
        const linkedToCaller = grant.memberId === member.memberId
          || callerPersons.some(p => matchesVerifiedIdentity(p, grant.person))
        if (!linkedToCaller) continue
        if (grant.status === 'revoked') {
          return deny('PARTICIPANT_GRANT_REVOKED', `Participant grant for member '${member.memberId}' on project '${projectCode}' has been revoked`)
        }
        hasActiveParticipantGrant = true
        if (!callerPersons.some(p => matchesVerifiedIdentity(p, grant.person))) {
          callerPersons.push(grant.person)
        }
      }
      for (const person of callerPersons) {
        if (this.reader.isStaticPersonRevoked?.(personKey(person)) === true) {
          return deny('PARTICIPANT_GRANT_REVOKED', 'Caller identity binding has been revoked')
        }
      }
    } else {
      const person = request.caller.person
      callerPersons = [person]
      if (this.reader.isStaticPersonRevoked?.(personKey(person)) === true) {
        return deny('PARTICIPANT_GRANT_REVOKED', 'Caller identity binding has been revoked')
      }

      // Check for exact vs mismatched-family participant grants.
      let matchedActiveGrant: AuthorizableParticipantGrantView | undefined
      let matchedRevokedGrant = false
      let familyMismatchGrant = false
      for (const grant of grants) {
        if (matchesVerifiedIdentity(grant.person, person)) {
          if (grant.status === 'revoked') {
            matchedRevokedGrant = true
          } else {
            matchedActiveGrant = grant
          }
        } else if (hasSameValueDifferentFamily(grant.person, person)) {
          familyMismatchGrant = true
        }
      }
      if (matchedRevokedGrant) {
        return deny('PARTICIPANT_GRANT_REVOKED', `Participant grant for project '${projectCode}' has been revoked`)
      }
      hasActiveParticipantGrant = matchedActiveGrant !== undefined

      // Resolve any linked org member strictly by linkedMemberId, grant.memberId, or exact VerifiedPerson match.
      const resolvedMemberId = request.caller.linkedMemberId ?? matchedActiveGrant?.memberId ?? null
      const linkedMember = resolvedMemberId !== null
        ? this.reader.getOrgMember(resolvedMemberId)
        : this.reader.listOrgMembers().find(
          m => m.tenantId === tenantId && m.feishuPerson != null && matchesVerifiedIdentity(m.feishuPerson, person),
        )

      if (linkedMember !== undefined) {
        if (linkedMember.status !== 'active') {
          return deny('MEMBER_REMOVED', `Linked organization member '${linkedMember.memberId}' has been removed`)
        }
        const memberDevices = this.reader.listMemberDevices(linkedMember.memberId)
        if (memberDevices.length > 0 && memberDevices.every(d => d.status !== 'active')) {
          return deny('DEVICE_REVOKED', `All enrolled devices for member '${linkedMember.memberId}' have been revoked`)
        }
        activeMember = linkedMember
        hasLiveProjectMembership = linkedMember.authorizedProjects.includes(projectCode)
      }

      // On channel path without static TaskAuthority, require an active project participant grant
      // (a valid identity binding alone without an active project participant grant fails closed).
      const hasStaticGrant = this.reader.hasStaticTaskGrant?.(projectCode, person) === true
      if (!hasActiveParticipantGrant && !hasStaticGrant) {
        if (familyMismatchGrant) {
          return deny('IDENTITY_FAMILY_MISMATCH', `Caller identity family '${person.family}' does not match any active participant grant for project '${projectCode}'`)
        }
        return deny(
          'PARTICIPANT_GRANT_REQUIRED',
          `Verified identity binding lacks an active project participant grant for project '${projectCode}'`,
        )
      }
    }

    // 6. Check durable server-owned private task ownership & sequence validity when present.
    let matchesPrivateTaskOwner = false
    if (request.serverOwnedTask !== undefined && request.serverOwnedTask !== null) {
      const task = request.serverOwnedTask
      if (task.tenantId !== tenantId) {
        return deny('TENANT_MISMATCH', `Task '${task.taskId}' belongs to another tenant`)
      }
      if (task.projectCode !== projectCode) {
        return deny('PROJECT_NOT_AUTHORIZED', `Task '${task.taskId}' belongs to project '${task.projectCode}', not '${projectCode}'`)
      }
      if (request.revisionId !== undefined && task.revisionId !== undefined && task.revisionId !== request.revisionId) {
        return deny('AUDIENCE_DENIED', `Task '${task.taskId}' is pinned to revision '${task.revisionId}', not '${request.revisionId}'`)
      }
      if (task.capabilityRevoked === true) {
        return deny('CAPABILITY_DISABLED', `Task '${task.taskId}' had its granted capability revoked`)
      }
      if (activeMember !== undefined && task.pinnedMembershipAuthSeq !== undefined) {
        const removedSeq = this.reader.getMemberRemovedAtSeq(activeMember.memberId)
        if (removedSeq !== undefined && removedSeq > task.pinnedMembershipAuthSeq) {
          return deny('MEMBER_REMOVED', `Member '${activeMember.memberId}' was removed after task '${task.taskId}' was pinned`)
        }
      }
      if (request.caller.kind === 'device') {
        const memberMatch = task.ownerMemberId !== null && task.ownerMemberId === request.caller.memberId
        const personMatch = task.ownerMemberId === null
          && task.ownerPersonKey !== null
          && callerPersons.some(p => personKey(p) === task.ownerPersonKey)
        matchesPrivateTaskOwner = memberMatch || personMatch
      } else {
        matchesPrivateTaskOwner = task.ownerPersonKey !== null
          && personKey(request.caller.person) === task.ownerPersonKey
      }
    }

    if (request.requirePrivateOwner === true) {
      if (request.serverOwnedTask === undefined || request.serverOwnedTask === null) {
        return deny('TASK_NOT_FOUND', 'Private-task authorization requires a durable server-owned task record')
      }
      if (!matchesPrivateTaskOwner) {
        return deny('NOT_PRIVATE_TASK_OWNER', `Caller does not own private task '${request.serverOwnedTask.taskId}'`)
      }
    }

    // 7. Enforce project membership requirement for direct project hub / asset / plan / mutation operations.
    if (request.requireProjectMembership === true) {
      if (request.caller.kind === 'device' && !hasLiveProjectMembership) {
        return deny('PROJECT_NOT_AUTHORIZED', `Member '${request.caller.memberId}' is not authorized for project '${projectCode}'`)
      }
      if (request.caller.kind === 'channel_person' && !hasActiveParticipantGrant && !hasLiveProjectMembership) {
        return deny('PROJECT_NOT_AUTHORIZED', `Caller is not authorized for project '${projectCode}'`)
      }
    }

    // 8. Enforce pinned audienceScope intersection (never relying on static TaskAuthority; failing closed on empty narrow allowlists).
    let accessMode: 'private_owner' | 'narrow_allowlist' | 'project_member' | 'organization_wide' = 'project_member'
    if (request.revisionId !== undefined && revision !== undefined) {
      if (matchesPrivateTaskOwner) {
        // Private owner still requires active project membership / active participant grant on this project.
        if (request.caller.kind === 'device' && !hasLiveProjectMembership && audienceScope !== 'organization_wide') {
          return deny('PROJECT_NOT_AUTHORIZED', `Private task owner '${request.caller.memberId}' is no longer authorized for project '${projectCode}'`)
        }
        accessMode = 'private_owner'
      } else if (audienceScope === 'organization_wide') {
        accessMode = 'organization_wide'
      } else if (audienceScope === 'project_members') {
        if (request.caller.kind === 'device' && !hasLiveProjectMembership) {
          return deny('PROJECT_NOT_AUTHORIZED', `Member '${request.caller.memberId}' is not authorized for project '${projectCode}'`)
        }
        if (request.caller.kind === 'channel_person' && !hasActiveParticipantGrant && !hasLiveProjectMembership) {
          return deny('PARTICIPANT_GRANT_REQUIRED', `Caller lacks active project membership or participant grant for '${projectCode}'`)
        }
        accessMode = 'project_member'
      } else {
        // audienceScope === 'narrow': explicit allowlist ONLY (fail closed when empty!).
        const allowlist = [
          ...(revision.manifest?.desiredAudience.readers ?? []),
          ...(revision.manifest?.desiredAudience.approvers ?? []),
        ]
        if (allowlist.length === 0) {
          return deny(
            'NARROW_ALLOWLIST_EMPTY',
            `Revision '${revision.revisionId}' uses narrow audience scope with an empty allowlist; failing closed`,
          )
        }
        if (callerPersons.length === 0) {
          return deny(
            'IDENTITY_BINDING_MISSING',
            `Narrow audience on revision '${revision.revisionId}' requires a verified identity binding matching the explicit allowlist`,
          )
        }
        const matchedAllowlist = allowlist.some(entry =>
          callerPersons.some(person => matchesVerifiedIdentity(entry, person)),
        )
        if (!matchedAllowlist) {
          const familyMismatch = allowlist.some(entry =>
            callerPersons.some(person => hasSameValueDifferentFamily(entry, person)),
          )
          if (familyMismatch) {
            return deny(
              'IDENTITY_FAMILY_MISMATCH',
              `Caller identity family does not match the narrow allowlist on revision '${revision.revisionId}'`,
            )
          }
          return deny(
            'AUDIENCE_DENIED',
            `Caller is outside the approved narrow allowlist for revision '${revision.revisionId}'`,
          )
        }
        // Also require live project authorization on device callers so removed-project members never regain narrow access.
        if (request.caller.kind === 'device' && !hasLiveProjectMembership) {
          return deny('PROJECT_NOT_AUTHORIZED', `Member '${request.caller.memberId}' is not authorized for project '${projectCode}'`)
        }
        accessMode = 'narrow_allowlist'
      }
    } else if (matchesPrivateTaskOwner) {
      accessMode = 'private_owner'
    }

    // 9. Evaluate seat capability grants and live disablement sequences when requested.
    let effectiveSeat: EffectiveSeatCapabilityResolution | undefined
    if (request.seatCheck !== undefined && revision?.manifest != null) {
      const employeeId = revision.manifest.target.id
      const audience: CapabilityAudience = request.audience ?? 'private'
      const disabledWeb = this.reader.listDisabledWebCapabilities(employeeId)
      const disabledConnectors = this.reader.listDisabledConnectorCapabilities(employeeId)
      const disabledProject = this.reader.listDisabledProjectCapabilities(employeeId, projectCode)
      const availableWeb = request.seatCheck.availableOptionalWebTools
        ?? (request.seatCheck.webReadiness !== undefined
          ? availableOptionalWebToolsFromReadiness(request.seatCheck.webReadiness)
          : undefined)
      effectiveSeat = resolveEffectiveSeatCapabilities({
        manifestVersion: revision.manifest.manifestVersion,
        sourceKind: revision.manifest.sourceKind,
        seat: request.seatCheck.seat,
        role: request.seatCheck.role,
        audience,
        availableOptionalTools: availableWeb,
        disabledCapabilities: disabledWeb,
        revisionApprovedAtSeq: revision.approvedAtSeq,
        groupWebGrantsSupported: request.seatCheck.webReadiness?.groupWebGrantsSupported,
        connectorReadiness: request.seatCheck.connectorReadiness,
        disabledConnectorCapabilities: disabledConnectors,
        revisionApprovedAtConnectorSeq: this.reader.getRevisionApprovedAtConnectorSeq?.(revision.revisionId),
        projectReadiness: request.seatCheck.projectReadiness,
        disabledProjectCapabilities: disabledProject,
      })

      for (const reqTool of request.seatCheck.requiredTools ?? []) {
        if (!effectiveSeat.effectiveTools.has(reqTool)) {
          return deny(
            'CAPABILITY_DISABLED',
            `Tool '${reqTool}' is not permitted or has been disabled for revision '${revision.revisionId}' (${audience})`,
          )
        }
      }
    }

    return {
      allowed: true,
      tenantId,
      projectCode,
      revisionId: request.revisionId ?? null,
      audienceScope,
      accessMode,
      authorizationSeq,
      membershipAuthSeq,
      ...(effectiveSeat !== undefined ? { effectiveSeat } : {}),
    }
  }

  /**
   * Authorize a designated project manager for project publication or handoff approvals.
   * Strictly separates host administrators from project managers: being an SSH-verified host
   * administrator alone grants zero project manager approval authority and is rejected.
   *
   * @param input - Authenticated caller, project code, and optional pinned revision approver list.
   * @returns Structured allow (`accessMode: 'designated_manager'`) or fail-closed deny decision.
   */
  authorizeProjectManager(input: {
    readonly caller: CloudAuthorizationCaller
    readonly projectCode: string
    readonly revisionId?: string | undefined
  }): CloudAuthorizationDecision {
    const authorizationSeq = this.reader.getCapabilityAuthorizationSeq()
    const membershipAuthSeq = this.reader.getMembershipAuthorizationSeq()
    const tenantId = this.reader.tenantId
    const revision = input.revisionId !== undefined ? this.reader.getRevision(input.revisionId) : undefined
    const audienceScope: PublicationAudienceScope = revision !== undefined
      ? this.reader.getEffectiveAudienceScope(revision.revisionId)
      : 'project_members'

    const deny = (code: CloudAuthorizationDenialCode, reason: string): CloudAuthorizationDecision => ({
      allowed: false,
      code,
      reason,
      tenantId,
      projectCode: input.projectCode,
      revisionId: input.revisionId ?? null,
      audienceScope,
      authorizationSeq,
      membershipAuthSeq,
    })

    if (input.caller.tenantId !== tenantId) {
      return deny('TENANT_MISMATCH', `Caller tenant '${input.caller.tenantId}' does not match tenant '${tenantId}'`)
    }
    if (input.revisionId !== undefined) {
      if (!revision) {
        return deny('REVISION_NOT_FOUND', `Revision '${input.revisionId}' does not exist`)
      }
      if (isRevisionRevoked(revision)) {
        return deny('REVISION_REVOKED', `Revision '${revision.revisionId}' has been revoked`)
      }
    }

    let member: OrgMemberRecord | undefined
    let callerPersons: VerifiedPerson[] = []
    if (input.caller.kind === 'device') {
      const device = this.reader.getOrgDevice(input.caller.deviceId)
      if (!device || device.tenantId !== tenantId || device.memberId !== input.caller.memberId) {
        return deny('DEVICE_NOT_FOUND', `Device '${input.caller.deviceId}' was not found`)
      }
      if (device.status !== 'active' || device.revokedAt !== null) {
        return deny('DEVICE_REVOKED', `Device '${device.deviceId}' has been revoked`)
      }
      member = this.reader.getOrgMember(input.caller.memberId)
      if (!member || member.tenantId !== tenantId) {
        return deny('MEMBER_NOT_FOUND', `Member '${input.caller.memberId}' was not found`)
      }
      if (member.status !== 'active') {
        return deny('MEMBER_REMOVED', `Member '${member.memberId}' has been removed`)
      }
      if (!member.authorizedProjects.includes(input.projectCode)) {
        return deny('PROJECT_NOT_AUTHORIZED', `Member '${member.memberId}' is not authorized for project '${input.projectCode}'`)
      }
      if (member.feishuPerson) callerPersons.push(member.feishuPerson)
      const callerVerifiedPerson = input.caller.verifiedPerson
      if (callerVerifiedPerson && !callerPersons.some(p => matchesVerifiedIdentity(p, callerVerifiedPerson))) {
        callerPersons.push(callerVerifiedPerson)
      }
    } else {
      const callerPerson = input.caller.person
      callerPersons = [callerPerson]
      const grants = this.reader.listParticipantGrants(input.projectCode)
      const activeGrant = grants.find(g => g.status === 'active' && matchesVerifiedIdentity(g.person, callerPerson))
      const revokedGrant = grants.find(g => g.status === 'revoked' && matchesVerifiedIdentity(g.person, callerPerson))
      if (revokedGrant) {
        return deny('PARTICIPANT_GRANT_REVOKED', `Participant grant for project '${input.projectCode}' has been revoked`)
      }
      if (!activeGrant) {
        return deny('PARTICIPANT_GRANT_REQUIRED', `Caller lacks an active participant grant for project '${input.projectCode}'`)
      }
      const memberId = input.caller.linkedMemberId ?? activeGrant.memberId
      if (memberId !== null) {
        member = this.reader.getOrgMember(memberId)
        if (member !== undefined && member.status !== 'active') {
          return deny('MEMBER_REMOVED', `Member '${member.memberId}' has been removed`)
        }
      }
    }

    // Check explicit per-project designated manager table first.
    const designatedManagers = this.reader.listProjectManagers(input.projectCode)
    const activeMemberId = member?.memberId
    const isExplicitProjectManager = activeMemberId !== undefined && designatedManagers.some(
      mgr => mgr.tenantId === tenantId
        && mgr.projectCode === input.projectCode
        && mgr.memberId === activeMemberId
        && mgr.status === 'active',
    )

    // Check explicit revision approver list strictly by exact VerifiedPerson identity (never display label!).
    const approvers = revision?.manifest?.desiredAudience.approvers ?? []
    const isRevisionApprover = approvers.length > 0
      && callerPersons.some(person => approvers.some(app => matchesVerifiedIdentity(app, person)))

    if (!isExplicitProjectManager && !isRevisionApprover) {
      const isHostAdmin = (input.caller.kind === 'device' && input.caller.isHostAdmin === true)
        || member?.role === 'admin'
      if (isHostAdmin) {
        return deny(
          'HOST_ADMIN_NOT_MANAGER',
          `Host administrator '${member?.memberId ?? 'unknown'}' is not a designated project manager for '${input.projectCode}' and cannot approve project publications or handoffs`,
        )
      }
      return deny(
        'NOT_DESIGNATED_MANAGER',
        `Caller is not a designated project manager for project '${input.projectCode}'`,
      )
    }

    return {
      allowed: true,
      tenantId,
      projectCode: input.projectCode,
      revisionId: input.revisionId ?? null,
      audienceScope,
      accessMode: 'designated_manager',
      authorizationSeq,
      membershipAuthSeq,
    }
  }
}
