/**
 * Read-only Stage 0 institution inspection, workspace authorization helpers,
 * and unloaded persistence validators for standing institution squads.
 * @module @deepseek-ai/dsh-experimental-assistant-registry/institution-governance
 */

import type { Context } from '@deepseek-ai/cordis'
import { modelSelectionProjectionDefinition } from '@deepseek-ai/dsh-agent'
import {
  canonicalWorkspacePath,
  formatProviderFailureSummary,
  INSTITUTION_SQUADS,
  memberExecutionProjectionDefinition,
  teamProjectionDefinition,
  type InstitutionCatalogFile,
  type InstitutionSquadDefinition,
  type TeamMemberSnapshot,
} from '@deepseek-ai/dsh-experimental-agent-team'
import { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { foldSubagentDescriptor } from '@deepseek-ai/dsh-subagent'
import { readPersistedSession, type PersistedSessionView } from './persisted.ts'
import type {
  AssistantModelSelection,
  InstitutionAdoptionRecord,
  InstitutionInspectionRoute,
  InstitutionSquadInspection,
  InstitutionSquadInspectionClassification,
  InstitutionSquadInspectionSeat,
  ProvisioningOperation,
  TeamDefinition,
  TeamSeat,
} from './types.ts'

/** Minimal workspace record shape read from `workspaceRegistry` when mounted. */
export interface WorkspaceLookupRecord {
  readonly id: string
  readonly path: string
  readonly title?: string | undefined
}

interface WorkspaceRegistryReader {
  get?(id: string): WorkspaceLookupRecord | undefined
  list?(): readonly WorkspaceLookupRecord[]
}

/** Validated child binding and verified route extracted during adoption or repair. */
export interface ValidatedInstitutionChild {
  readonly seatName: string
  readonly memberId: SessionId
  readonly phase: TeamMemberSnapshot['phase']
  readonly effectiveRoute?: AssistantModelSelection | undefined
  readonly actualRoute?: AssistantModelSelection | undefined
}

/** Validated Lead and child snapshot derived purely from durable persistence (works unloaded). */
export interface ValidatedInstitutionSnapshot {
  readonly leadSessionId: SessionId
  readonly leadFormatVersion: number
  readonly leadWorkspacePath?: string | undefined
  readonly leadActualRoute?: AssistantModelSelection | undefined
  readonly seatMappings: Record<string, SessionId>
  readonly children: readonly ValidatedInstitutionChild[]
}

function readWorkspaceRegistry(ctx: Context): WorkspaceRegistryReader | undefined {
  return ctx.get('workspaceRegistry')
}

/**
 * Look up one registered workspace by identifier and canonicalize its path.
 * @param ctx - Cordis host context.
 * @param workspaceId - workspace identifier to resolve.
 * @returns normalized workspace record, or `undefined` if unknown/unavailable.
 */
export async function resolveWorkspaceById(
  ctx: Context,
  workspaceId: string,
): Promise<WorkspaceLookupRecord | undefined> {
  const registry = readWorkspaceRegistry(ctx)
  if (!registry) return undefined
  const found = registry.get?.(workspaceId) ?? registry.list?.().find(item => item.id === workspaceId)
  if (!found) return undefined
  return {
    id: found.id,
    path: await canonicalWorkspacePath(found.path),
    ...(found.title !== undefined ? { title: found.title } : {}),
  }
}

/**
 * Look up the registered workspace matching one canonical directory path.
 * @param ctx - Cordis host context.
 * @param rawPath - candidate workspace directory path.
 * @returns matching normalized workspace record, or `undefined`.
 */
export async function resolveWorkspaceByPath(
  ctx: Context,
  rawPath: string,
): Promise<WorkspaceLookupRecord | undefined> {
  const registry = readWorkspaceRegistry(ctx)
  if (!registry?.list) return undefined
  const canonical = await canonicalWorkspacePath(rawPath)
  for (const item of registry.list()) {
    if ((await canonicalWorkspacePath(item.path)) === canonical) {
      return {
        id: item.id,
        path: canonical,
        ...(item.title !== undefined ? { title: item.title } : {}),
      }
    }
  }
  return undefined
}

/**
 * Format an actionable workspace denial error when a team belongs to a different project.
 * @param squadLabel - squad identifier or team name.
 * @param owner - resolved owning workspace title or path, if known.
 * @returns formatted error instance.
 */
export function workspaceDeniedError(squadLabel: string, owner?: string): Error {
  return owner
    ? new Error(`Workspace access denied: '${squadLabel}' belongs to '${owner}'`)
    : new Error(`Workspace access denied: ownership of '${squadLabel}' could not be verified`)
}

/** Enforcement options for workspace ownership checks. */
export interface WorkspaceAuthorizationOptions {
  /** Reject omitted caller workspace context and unverified/unregistered owner workspaces. */
  readonly requireWorkspaceContext?: boolean | undefined
  /** Whether a bare `requestedWorkspacePath` satisfies context when `requestedWorkspaceId` is omitted. */
  readonly allowRequestedPathFallback?: boolean | undefined
}

/**
 * Verify that an owning workspace path matches a requested workspace ID and/or path.
 * Fails loud whenever requested ownership cannot be established, conflicts with stored metadata, or diverges.
 * @param ctx - Cordis host context.
 * @param squadLabel - label for error diagnostics.
 * @param ownerPath - bound Lead `cwd` or team `sharedWorkspaceId` path.
 * @param ownerWorkspaceId - bound `team.sharedWorkspaceId`, if any.
 * @param requestedWorkspaceId - caller workspace id, if supplied.
 * @param requestedWorkspacePath - caller workspace path, if supplied.
 * @param options - strictness flags for institution-facing Host entry points.
 */
export async function assertWorkspaceAuthorized(
  ctx: Context,
  squadLabel: string,
  ownerPath: string | undefined,
  ownerWorkspaceId: string | undefined,
  requestedWorkspaceId?: string,
  requestedWorkspacePath?: string,
  options: WorkspaceAuthorizationOptions = {},
): Promise<void> {
  const canonicalOwnerPath = ownerPath !== undefined ? await canonicalWorkspacePath(ownerPath) : undefined
  const ownerWsById = ownerWorkspaceId !== undefined
    ? await resolveWorkspaceById(ctx, ownerWorkspaceId)
    : undefined
  const ownerWsByPath = ownerWsById === undefined && canonicalOwnerPath !== undefined
    ? await resolveWorkspaceByPath(ctx, canonicalOwnerPath)
    : undefined
  const ownerWs = ownerWsById ?? ownerWsByPath
  const ownerLabel = ownerWs?.title ?? canonicalOwnerPath ?? ownerWorkspaceId

  // Any divergence between stored sharedWorkspaceId and Lead cwd is always a hard conflict.
  if (ownerWorkspaceId !== undefined) {
    if (ownerWsById !== undefined && canonicalOwnerPath !== undefined && ownerWsById.path !== canonicalOwnerPath) {
      throw workspaceDeniedError(squadLabel, ownerWsById.title ?? ownerWsById.path)
    }
    if (
      ownerWsById === undefined
      && (options.requireWorkspaceContext === true
        || requestedWorkspaceId !== undefined
        || requestedWorkspacePath !== undefined)
    ) {
      throw workspaceDeniedError(squadLabel, ownerLabel)
    }
  }

  if (requestedWorkspaceId === undefined && requestedWorkspacePath === undefined) {
    if (options.requireWorkspaceContext === true) {
      throw workspaceDeniedError(squadLabel, ownerLabel)
    }
    return
  }
  if (options.allowRequestedPathFallback === false && requestedWorkspaceId === undefined) {
    throw workspaceDeniedError(squadLabel, ownerLabel)
  }
  if (options.requireWorkspaceContext === true && ownerWs === undefined) {
    throw workspaceDeniedError(squadLabel, ownerLabel)
  }
  if (canonicalOwnerPath === undefined && ownerWs === undefined) {
    throw workspaceDeniedError(squadLabel, undefined)
  }

  if (requestedWorkspaceId !== undefined) {
    if (requestedWorkspaceId.trim() === '') {
      throw workspaceDeniedError(squadLabel, ownerLabel)
    }
    const requestedWs = await resolveWorkspaceById(ctx, requestedWorkspaceId)
    if (requestedWs === undefined) {
      throw workspaceDeniedError(squadLabel, ownerLabel)
    }
    const expectedPath = ownerWs?.path ?? canonicalOwnerPath
    if (expectedPath === undefined || requestedWs.path !== expectedPath) {
      throw workspaceDeniedError(squadLabel, ownerLabel)
    }
  }

  if (requestedWorkspacePath !== undefined) {
    const reqCanonical = await canonicalWorkspacePath(requestedWorkspacePath)
    if (options.requireWorkspaceContext === true) {
      const reqWs = await resolveWorkspaceByPath(ctx, reqCanonical)
      if (reqWs === undefined) {
        throw workspaceDeniedError(squadLabel, ownerLabel)
      }
    }
    const expectedPath = ownerWs?.path ?? canonicalOwnerPath
    if (expectedPath === undefined || reqCanonical !== expectedPath) {
      throw workspaceDeniedError(squadLabel, ownerLabel)
    }
  }
}

function foldPersistedTeamMembers(persisted: PersistedSessionView): readonly TeamMemberSnapshot[] {
  let state = teamProjectionDefinition.init(persisted.header)
  for (const event of persisted.events) {
    state = teamProjectionDefinition.apply(state, event)
  }
  return state.members
}

function foldPersistedExecution(persisted: PersistedSessionView) {
  let state = memberExecutionProjectionDefinition.init(persisted.header, persisted.inheritedEventCount)
  for (const event of persisted.events) {
    state = memberExecutionProjectionDefinition.apply(state, event)
  }
  return state
}

function foldPersistedModelSelection(
  header: PersistedSessionView['header'],
  inheritedEventCount: PersistedSessionView['inheritedEventCount'],
  events: readonly SessionEvent[],
) {
  let state = modelSelectionProjectionDefinition.init(header, inheritedEventCount)
  for (const event of events) {
    state = modelSelectionProjectionDefinition.apply(state, event)
  }
  return state
}

async function resolveChildWorkspaceMismatch(
  leadWorkspaceCanonical: string | undefined,
  childCwd: string | undefined,
): Promise<string | undefined> {
  const childCanonical = childCwd !== undefined ? await canonicalWorkspacePath(childCwd) : undefined
  if (leadWorkspaceCanonical !== undefined && childCanonical !== leadWorkspaceCanonical) {
    return `workspace '${childCanonical ?? 'none'}' does not match Lead workspace '${leadWorkspaceCanonical}'`
  }
  if (leadWorkspaceCanonical === undefined && childCanonical !== undefined) {
    return `workspace '${childCanonical}' does not match unbound Lead workspace`
  }
  return undefined
}

function toSelectionFromRoute(
  route: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string | undefined } | null | undefined,
): AssistantModelSelection | undefined {
  if (!route) return undefined
  return {
    provider: route.provider,
    model: route.model,
    ...(route.reasoningEffort !== undefined ? { reasoningEffort: route.reasoningEffort } : {}),
  }
}

function sameSelection(
  left: InstitutionInspectionRoute | undefined,
  right: InstitutionInspectionRoute | undefined,
): boolean {
  if (!left || !right) return false
  return left.provider === right.provider
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort
}

function formatFailureText(failure: { readonly code?: string; readonly status?: number; readonly message: string }): string {
  return formatProviderFailureSummary(failure)
}

/**
 * Validate one legacy Lead Session and every baked-in teammate child strictly from durable persistence.
 * Does not require live Agents to be loaded and never writes or resumes sessions.
 * @param persistence - session persistence reader.
 * @param leadSessionId - standing Lead session identifier.
 * @param squadDef - baked-in squad definition.
 * @param liveSession - optional attached live Session (used only when persisted read has uncommitted tail).
 * @param liveChildReader - optional callback reading live child sessions when already loaded.
 * @param liveRouteReader - optional callback reading explicit live Agent route when loaded without persisted events.
 * @returns validated snapshot with verified child IDs and effective routes.
 */
export async function validatePersistedInstitutionSquad(
  persistence: SessionPersistence,
  leadSessionId: SessionId,
  squadDef: InstitutionSquadDefinition,
  liveSession?: Session,
  liveChildReader?: (memberId: SessionId) => Session | undefined,
  liveRouteReader?: (memberId: SessionId) => AssistantModelSelection | undefined,
): Promise<ValidatedInstitutionSnapshot> {
  const leadStat = await persistence.stat(leadSessionId)
  if (leadStat === undefined && !liveSession) {
    throw new Error(`Lead session '${leadSessionId}' is not persisted`)
  }
  const leadPersisted = await readPersistedSession(persistence, leadSessionId)
  const leadMembers = liveSession
    ? (() => {
      let state = teamProjectionDefinition.init(liveSession.header)
      // oxlint-disable-next-line typescript/no-deprecated -- Unloading-safe validation folds attached Lead events read-only.
      for (const event of liveSession.snapshotEvents()) {
        state = teamProjectionDefinition.apply(state, event)
      }
      return state.members
    })()
    : foldPersistedTeamMembers(leadPersisted)
  const leadEvents = liveSession
    ? (() => {
      // oxlint-disable-next-line typescript/no-deprecated -- Unloading-safe validation folds attached Lead events read-only.
      return liveSession.snapshotEvents()
    })()
    : leadPersisted.events
  const leadExec = liveSession
    ? (() => {
      let state = memberExecutionProjectionDefinition.init(liveSession.header, liveSession.inheritedEventCount)
      for (const event of leadEvents) state = memberExecutionProjectionDefinition.apply(state, event)
      return state
    })()
    : foldPersistedExecution(leadPersisted)
  const leadActualRoute = toSelectionFromRoute(leadExec.lastActualRoute)
  const rawLeadCwd = liveSession?.header.cwd ?? leadPersisted.header.cwd
  const leadCwdCanonical = rawLeadCwd !== undefined ? await canonicalWorkspacePath(rawLeadCwd) : undefined
  const seatMappings: Record<string, SessionId> = {}
  const children: ValidatedInstitutionChild[] = []

  for (const seatDef of squadDef.seats) {
    const member = leadMembers.find(m => m.name === seatDef.name)
    if (!member) {
      throw new Error(`Child member '${seatDef.name}' not found on squad lead '${leadSessionId}'`)
    }
    if (member.phase !== 'active') {
      throw new Error(`Child member '${seatDef.name}' ('${member.id}') has non-active phase '${member.phase}'`)
    }
    let loaded: PersistedSessionView
    const liveChild = liveChildReader?.(member.id)
    try {
      loaded = await readPersistedSession(persistence, member.id)
    } catch (err: unknown) {
      throw new Error(
        `Child session '${member.id}' for seat '${seatDef.name}' is unreadable: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    const parentPointer = liveChild?.header.parentSession ?? loaded.header.parentSession
    if (parentPointer !== leadSessionId) {
      throw new Error(
        `Child session '${member.id}' parent descriptor mismatch: expected '${leadSessionId}', got '${parentPointer}'`,
      )
    }
    const childWorkspaceError = await resolveChildWorkspaceMismatch(
      leadCwdCanonical,
      liveChild?.header.cwd ?? loaded.header.cwd,
    )
    if (childWorkspaceError !== undefined) {
      throw new Error(`Child session '${member.id}' workspace mismatch for seat '${seatDef.name}': ${childWorkspaceError}`)
    }

    const suffix = liveChild
      ? (() => {
        // oxlint-disable-next-line typescript/no-deprecated -- Read-only suffix fold from attached live child session.
        return liveChild.snapshotEvents(liveChild.inheritedEventCount)
      })()
      : loaded.events.slice(loaded.inheritedEventCount)
    const descriptor = foldSubagentDescriptor(suffix)
    if (descriptor?.mode !== 'continuable') {
      throw new Error(`Child session '${member.id}' continuation descriptor mismatch: mode is not continuable`)
    }
    const exec = liveChild
      ? (() => {
        let state = memberExecutionProjectionDefinition.init(liveChild.header, liveChild.inheritedEventCount)
        // oxlint-disable-next-line typescript/no-deprecated -- Read-only execution fold from attached live child session.
        for (const event of liveChild.snapshotEvents()) state = memberExecutionProjectionDefinition.apply(state, event)
        return state
      })()
      : foldPersistedExecution(loaded)
    const actualRoute = toSelectionFromRoute(exec.lastActualRoute)
    const selState = foldPersistedModelSelection(
      liveChild?.header ?? loaded.header,
      liveChild?.inheritedEventCount ?? loaded.inheritedEventCount,
      suffix,
    )
    const descriptorRoute =
      descriptor.agentProvider !== undefined && descriptor.agentModel !== undefined
        ? {
          provider: descriptor.agentProvider,
          model: descriptor.agentModel,
          ...(descriptor.agentReasoningEffort !== undefined
            ? { reasoningEffort: String(descriptor.agentReasoningEffort) }
            : {}),
        }
        : undefined
    const liveCtx = liveChild?.requestContext()
    const liveAgentRoute = liveRouteReader?.(member.id)
    const effectiveRoute =
      toSelectionFromRoute(selState.pending)
      ?? toSelectionFromRoute(selState.lastUsed)
      ?? liveAgentRoute
      ?? (liveCtx !== undefined ? { provider: liveCtx.provider, model: liveCtx.model } : undefined)
      ?? descriptorRoute
    if (effectiveRoute === undefined) {
      throw new Error(`Child session '${member.id}' for seat '${seatDef.name}' has no resolvable route source`)
    }
    seatMappings[seatDef.name] = member.id
    children.push({
      seatName: seatDef.name,
      memberId: member.id,
      phase: member.phase,
      effectiveRoute,
      ...(actualRoute !== undefined ? { actualRoute } : {}),
    })
  }

  return {
    leadSessionId,
    leadFormatVersion: leadPersisted.header.version,
    ...(rawLeadCwd !== undefined ? { leadWorkspacePath: rawLeadCwd } : {}),
    ...(leadActualRoute !== undefined ? { leadActualRoute } : {}),
    seatMappings,
    children,
  }
}

/**
 * Determine whether an active operation or team definition represents an uncommitted or partial institution adoption.
 * @param squadId - institution squad identifier.
 * @param team - candidate team definition.
 * @param seats - seats currently belonging to that team.
 * @param adoption - adoption record for the squad, if any.
 * @param legacyLeadId - legacy catalog Lead session id for the squad, if any.
 * @param operations - recorded provisioning operations.
 * @returns non-empty reason string when the team is partial/uncommitted and must be blocked from dispatch.
 */
export function partialAdoptionReason(
  squadId: InstitutionSquadDefinition['id'],
  team: TeamDefinition,
  seats: readonly TeamSeat[],
  adoption: InstitutionAdoptionRecord | undefined,
  legacyLeadId: string | undefined,
  operations: readonly ProvisioningOperation[],
): string | undefined {
  for (const op of operations) {
    if (op.status === 'completed') continue
    const payload = typeof op.payload === 'object' && op.payload !== null
      ? (op.payload as Record<string, unknown>)
      : undefined
    const sameSquad = payload?.kind === 'adopt_institution_squad' && payload.squadId === squadId
    const sameTeam = op.allocations.teamId === String(team.id)
    if (sameSquad || sameTeam) {
      return `Adoption operation '${op.id}' for squad '${squadId}' is incomplete (${op.status}/${op.checkpoint})`
    }
  }
  if (adoption !== undefined) {
    if (adoption.status !== 'active' && adoption.teamId === team.id) {
      return adoption.error
        ? `adoption for squad '${squadId}' requires repair: ${adoption.error}`
        : `adoption for squad '${squadId}' (${adoption.status}) requires repair`
    }
    return undefined
  }
  const hasCoordinatorSeat = seats.some(seat => seat.role === 'coordinator')
  const matchesLegacyLead = legacyLeadId !== undefined && team.leadSessionId !== undefined && String(team.leadSessionId) === legacyLeadId
  if (matchesLegacyLead || (team.templateOrigin === squadId && !hasCoordinatorSeat)) {
    return `Team '${team.id}' is a partial legacy adoption of squad '${squadId}' without an active adoption record`
  }
  return undefined
}

/**
 * Read-only Stage 0 inspection of all three baked-in institution squads.
 * Safe to invoke on live or copied `$DSH_HOME` with unloaded Leads: never resumes or writes sessions.
 * @param ctx - Cordis host context.
 * @param persistence - session persistence reader.
 * @param catalogFile - current legacy institution catalog.
 * @param teams - saved team definitions (including archived).
 * @param seatsByTeam - seat list resolver.
 * @param adoptions - current adoption records by squad id.
 * @param operations - recorded provisioning operations.
 * @returns redacted per-squad inspection summaries.
 */
export async function inspectInstitutionSquadsReadOnly(
  ctx: Context,
  persistence: SessionPersistence,
  catalogFile: InstitutionCatalogFile,
  teams: readonly TeamDefinition[],
  seatsByTeam: (teamId: TeamDefinition['id']) => readonly TeamSeat[],
  adoptions: ReadonlyMap<string, InstitutionAdoptionRecord>,
  operations: readonly ProvisioningOperation[],
): Promise<readonly InstitutionSquadInspection[]> {
  const results: InstitutionSquadInspection[] = []

  for (const squad of INSTITUTION_SQUADS) {
    const reasons: string[] = []
    const legacyLeadRaw = catalogFile.leads[squad.id]
    const adoption = adoptions.get(squad.id)
    const matchingTeams = teams.filter(team =>
      team.deletedAt === undefined
      && (team.templateOrigin === squad.id || (adoption !== undefined && adoption.teamId === team.id)),
    )
    const duplicateTeamIds = matchingTeams.length > 1 ? matchingTeams.map(team => team.id) : undefined
    if (duplicateTeamIds !== undefined) {
      reasons.push(`Multiple team definitions (${duplicateTeamIds.length}) exist for squad '${squad.id}'`)
    }

    const catalogSeats = catalogFile.seats[squad.id] ?? {}
    let leadPersisted: PersistedSessionView | undefined
    let leadMembers: readonly TeamMemberSnapshot[] = []
    let leadActualRoute: InstitutionInspectionRoute | undefined
    let leadWorkspacePath: string | undefined
    let leadWorkspaceCanonical: string | undefined
    let leadWorkspaceTitle: string | undefined
    let hasStructuralDefect = false

    if (legacyLeadRaw !== undefined) {
      const leadId = SessionId(legacyLeadRaw)
      const stat = await persistence.stat(leadId)
      if (stat === undefined) {
        hasStructuralDefect = true
        reasons.push(`Legacy catalog Lead session '${legacyLeadRaw}' does not exist in persistence`)
      } else {
        try {
          leadPersisted = await readPersistedSession(persistence, leadId)
          leadMembers = foldPersistedTeamMembers(leadPersisted)
          const leadExec = foldPersistedExecution(leadPersisted)
          leadActualRoute = toSelectionFromRoute(leadExec.lastActualRoute)
          leadWorkspacePath = leadPersisted.header.cwd
          if (leadWorkspacePath !== undefined) {
            leadWorkspaceCanonical = await canonicalWorkspacePath(leadWorkspacePath)
            const ws = await resolveWorkspaceByPath(ctx, leadWorkspaceCanonical)
            leadWorkspaceTitle = ws?.title
          } else {
            reasons.push(`Lead session '${legacyLeadRaw}' has no bound cwd workspace`)
          }
        } catch (err: unknown) {
          hasStructuralDefect = true
          reasons.push(`Lead session '${legacyLeadRaw}' is unreadable: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    }

    const seats: InstitutionSquadInspectionSeat[] = []
    for (const seatDef of squad.seats) {
      const member = leadMembers.find(candidate => candidate.name === seatDef.name)
      const catBinding = catalogSeats[seatDef.name]
      const catalogRoute: InstitutionInspectionRoute | undefined =
        catBinding?.provider !== undefined && catBinding.model !== undefined
          ? {
            provider: catBinding.provider,
            model: catBinding.model,
            ...(catBinding.reasoningEffort !== undefined ? { reasoningEffort: catBinding.reasoningEffort } : {}),
          }
          : undefined
      if (catBinding !== undefined && catBinding.mode !== 'follow_coordinator' && catalogRoute === undefined) {
        reasons.push(`Catalog seat '${seatDef.name}' has an incomplete route binding`)
      }

      if (member === undefined) {
        if (legacyLeadRaw !== undefined && leadPersisted !== undefined) {
          hasStructuralDefect = true
          reasons.push(`Seat '${seatDef.name}' is missing from Lead member roster`)
        }
        seats.push({
          name: seatDef.name,
          title: seatDef.title,
          ...(catalogRoute !== undefined ? { catalogRoute } : {}),
        })
        continue
      }

      if (member.phase !== 'active') {
        hasStructuralDefect = true
        reasons.push(`Seat '${seatDef.name}' member '${member.id}' is in non-active phase '${member.phase}'`)
      }

      const memberStat = await persistence.stat(member.id)
      if (memberStat === undefined) {
        hasStructuralDefect = true
        reasons.push(`Child session '${member.id}' for seat '${seatDef.name}' is missing`)
        seats.push({
          name: seatDef.name,
          title: seatDef.title,
          memberId: member.id,
          phase: member.phase,
          ...(catalogRoute !== undefined ? { catalogRoute } : {}),
        })
        continue
      }

      try {
        const childPersisted = await readPersistedSession(persistence, member.id)
        const suffix = childPersisted.events.slice(childPersisted.inheritedEventCount)
        const descriptor = foldSubagentDescriptor(suffix)
        const exec = foldPersistedExecution(childPersisted)
        const selState = foldPersistedModelSelection(
          childPersisted.header,
          childPersisted.inheritedEventCount,
          suffix,
        )
        const descriptorRoute: InstitutionInspectionRoute | undefined =
          descriptor?.mode === 'continuable' && descriptor.agentProvider !== undefined && descriptor.agentModel !== undefined
            ? {
              provider: descriptor.agentProvider,
              model: descriptor.agentModel,
              ...(descriptor.agentReasoningEffort !== undefined
                ? { reasoningEffort: String(descriptor.agentReasoningEffort) }
                : {}),
            }
            : undefined
        const lastActualRoute = toSelectionFromRoute(exec.lastActualRoute)
        const continuable = descriptor?.mode === 'continuable'
        if (childPersisted.header.parentSession !== SessionId(legacyLeadRaw ?? '')) {
          hasStructuralDefect = true
          reasons.push(`Child '${seatDef.name}' parentSession does not match Lead '${legacyLeadRaw ?? 'none'}'`)
        }
        if (leadPersisted !== undefined) {
          const childWsMismatch = await resolveChildWorkspaceMismatch(leadWorkspaceCanonical, childPersisted.header.cwd)
          if (childWsMismatch !== undefined) {
            hasStructuralDefect = true
            reasons.push(`Child '${seatDef.name}' ${childWsMismatch}`)
          }
        }
        if (!continuable) {
          hasStructuralDefect = true
          reasons.push(`Child '${seatDef.name}' descriptor is not continuable`)
        }
        const effectiveRoute =
          toSelectionFromRoute(selState.pending)
          ?? toSelectionFromRoute(selState.lastUsed)
          ?? descriptorRoute
        if (effectiveRoute === undefined) {
          hasStructuralDefect = true
          reasons.push(`Child '${seatDef.name}' has no resolvable route source`)
        }
        const pendingCatalogDiffers = catalogRoute !== undefined && !sameSelection(catalogRoute, effectiveRoute)
        const lastTurnOutcome: 'completed' | 'failed' | 'unsettled' | undefined =
          exec.settledOutcome === 'failed'
            ? 'failed'
            : exec.settledOutcome === 'completed'
              ? 'completed'
              : exec.activeTurn !== null
                ? 'unsettled'
                : undefined
        const lastTurnFailure = exec.settledOutcome === 'failed' && exec.settledError !== null
          ? formatFailureText(exec.settledError)
          : undefined
        seats.push({
          name: seatDef.name,
          title: seatDef.title,
          memberId: member.id,
          phase: member.phase,
          ...(childPersisted.header.parentSession !== undefined ? { parentSessionId: childPersisted.header.parentSession } : {}),
          formatVersion: childPersisted.header.version,
          continuable,
          ...(effectiveRoute !== undefined ? { effectiveRoute } : {}),
          ...(descriptorRoute !== undefined ? { descriptorRoute } : {}),
          ...(lastActualRoute !== undefined ? { lastActualRoute } : {}),
          ...(catalogRoute !== undefined ? { catalogRoute } : {}),
          pendingCatalogDiffers,
          ...(lastTurnOutcome !== undefined ? { lastTurnOutcome } : {}),
          ...(lastTurnFailure !== undefined ? { lastTurnFailure } : {}),
        })
      } catch (err: unknown) {
        hasStructuralDefect = true
        reasons.push(`Child '${seatDef.name}' session '${member.id}' is unreadable: ${err instanceof Error ? err.message : String(err)}`)
        seats.push({
          name: seatDef.name,
          title: seatDef.title,
          memberId: member.id,
          phase: member.phase,
          ...(catalogRoute !== undefined ? { catalogRoute } : {}),
        })
      }
    }

    let partialFound = false
    for (const team of matchingTeams) {
      const partialReason = partialAdoptionReason(
        squad.id,
        team,
        seatsByTeam(team.id),
        adoption,
        legacyLeadRaw,
        operations,
      )
      if (partialReason !== undefined) {
        partialFound = true
        if (!reasons.includes(partialReason)) reasons.push(partialReason)
      }
    }

    let classification: InstitutionSquadInspectionClassification
    if (adoption?.status === 'repair_needed' || partialFound) {
      classification = adoption ? 'repair_needed' : 'partial_adoption'
    } else if (adoption?.status === 'active') {
      classification = hasStructuralDefect
        ? 'repair_needed'
        : 'adopted'
    } else if (legacyLeadRaw === undefined) {
      classification = 'unprovisioned'
    } else if (hasStructuralDefect) {
      classification = 'invalid'
    } else {
      classification = 'adoptable'
    }

    results.push({
      squadId: squad.id,
      displayName: squad.displayName,
      classification,
      reasons,
      ...(legacyLeadRaw !== undefined ? { leadSessionId: SessionId(legacyLeadRaw) } : {}),
      ...(leadPersisted !== undefined ? { leadFormatVersion: leadPersisted.header.version } : {}),
      ...(leadWorkspacePath !== undefined ? { leadWorkspacePath } : {}),
      ...(leadWorkspaceTitle !== undefined ? { leadWorkspaceTitle } : {}),
      ...(leadActualRoute !== undefined ? { leadActualRoute } : {}),
      ...(adoption !== undefined ? { adoptedTeamId: adoption.teamId, adoptionStatus: adoption.status } : {}),
      ...(duplicateTeamIds !== undefined ? { duplicateTeamIds } : {}),
      seats,
    })
  }

  return results
}
